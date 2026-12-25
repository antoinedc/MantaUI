import Combine
import SwiftUI

// ===========================================================================
// Background jobs (spec §4).
//
// The sheet behind the chat overflow menu's "Background jobs" entry: every job
// THIS session started — a `delegate` job and a `task` subagent launched with
// `background: true` come through the same `delegate:list` — with its status,
// what it is doing, and a way to open its own session or stop it.
//
// Built from stock SwiftUI (NavigationStack + List), the same family as the
// Scheduled tasks / Secrets / Artifacts cards it sits beside, and refreshed the
// same way: on open, on `delegate.updated`, and on a 10 s poll while it is on
// screen.
//
// Tapping a job leaves the sheet and pushes the job's session as a normal chat
// screen (a sheet is the wrong container for content navigation); the caller
// owns that push through `onOpenSession`.
// ===========================================================================

/// Where a job's own window lives, so a caller that is handed only a child
/// session id can still build the navigation target for it.
struct BackgroundJobWindow: Equatable, Sendable {
    let project: String
    let index: Int
    let name: String
}

/// Live data behind the Background jobs sheet and the overflow entry's count.
@MainActor
final class BackgroundJobsStore: ObservableObject {

    /// The jobs this session started, live ones first, newest first.
    @Published private(set) var jobs: [DelegateJob] = []
    /// Child session ids whose tmux window still exists, i.e. the jobs whose
    /// session can actually be opened. A finished job's window is removed by the
    /// box, so most terminal rows are NOT in here.
    @Published private(set) var openableChildIDs: Set<String> = []
    /// True once a job fetch has come back (a first-load spinner vs. an empty
    /// list).
    @Published private(set) var loaded = false
    /// Set when the last fetch failed; the jobs already on screen are kept.
    @Published private(set) var loadError: String?
    /// True once the window lookup has succeeded at least once. Until then an
    /// unopenable row cannot honestly say "window closed" — it does not know.
    @Published private(set) var windowsKnown = false
    /// Per job: the clock skew taken when its current `view` was received (§5.3),
    /// so the detail sheet can tick elapsed / quiet / time-left locally.
    @Published private(set) var viewClocks: [String: JobViewClock] = [:]

    let sessionId: String
    private let api: MantaAPIClient
    private let eventStore: MantaEventStore?
    private var childWindows: [String: BackgroundJobWindow] = [:]
    private var pollTask: Task<Void, Never>?
    private var updatesSubscription: AnyCancellable?
    private var refreshing = false
    private var refreshQueued = false
    private var autoRefreshHolders = 0

    /// How often the sheet re-reads the list while it is on screen.
    private static let pollIntervalNanoseconds: UInt64 = 10_000_000_000

    /// `eventStore` is what lets the sheet refetch the instant the box reports a
    /// job change; without one the 10 s poll still keeps it fresh, just slower.
    init(api: MantaAPIClient, sessionId: String, eventStore: MantaEventStore? = nil) {
        self.api = api
        self.sessionId = sessionId
        self.eventStore = eventStore
    }

    /// Jobs still in flight (running, or paused awaiting a resume).
    var runningCount: Int { jobs.filter(\.isActive).count }

    /// The job record for a child session, if this session started it — the
    /// transcript uses it to tell a still-working background subagent from a
    /// finished one.
    func childStatus(_ childSessionID: String) -> String? {
        jobs.first(where: { $0.childSessionID == childSessionID })?.status
    }

    /// The window a child session lives in, when it has one.
    func window(forChild childSessionID: String) -> BackgroundJobWindow? {
        childWindows[childSessionID]
    }

    /// Re-fetch the jobs and which of their windows still exist. Overlapping
    /// calls are coalesced into one re-run rather than dropped.
    func refresh() async {
        if refreshing {
            refreshQueued = true
            return
        }
        refreshing = true
        defer { refreshing = false }
        repeat {
            refreshQueued = false
            await fetchOnce()
        } while refreshQueued
    }

    private func fetchOnce() async {
        do {
            let fetched = try await api.delegateList(sessionId: sessionId)
            let merged = BackgroundJobViewMerge.merge(existing: jobs, fetched: fetched)
            let list = BackgroundJobFormat.sorted(merged.jobs)
            if list != jobs { jobs = list }
            rebaseClocks(applied: merged.applied, now: Date())
            loadError = nil
        } catch {
            // Keep the jobs already on screen: a failed refresh must not blank
            // a list that loaded fine a moment ago.
            loadError = BackgroundJobFormat.failureReason(error)
        }
        loaded = true
        await refreshWindows()
    }

    /// The clock for a job's current view, if it has one.
    func clock(for jobId: String) -> JobViewClock? { viewClocks[jobId] }

    /// Re-base the skew of every job whose view was just taken, and drop the
    /// clocks of jobs that no longer have a view.
    private func rebaseClocks(applied: Set<String>, now: Date) {
        var next = viewClocks.filter { id, _ in jobs.contains { $0.id == id && $0.view != nil } }
        for job in jobs where applied.contains(job.id) {
            if let view = job.view { next[job.id] = JobViewClock(asOf: view.asOf, localNow: now) }
        }
        if next != viewClocks { viewClocks = next }
    }

    /// Patch one job from a `delegate.updated` frame (the rev rule). Returns
    /// true when the list must be re-read as well: the job is unknown, its
    /// status changed (nesting may change), or the box sent no view.
    @discardableResult
    func apply(_ update: BackgroundJobUpdate, now: Date = Date()) -> Bool {
        let patched = BackgroundJobViewMerge.patch(jobs, with: update)
        if patched.jobs != jobs { jobs = patched.jobs }
        if let id = patched.appliedID { rebaseClocks(applied: [id], now: now) }
        return patched.needsRefetch
    }

    private func refreshWindows() async {
        let children = Set(jobs.compactMap(\.childSessionID).filter { !$0.isEmpty })
        guard !children.isEmpty else {
            childWindows = [:]
            openableChildIDs = []
            return
        }
        guard let projects = try? await api.projects() else { return }
        var found: [String: BackgroundJobWindow] = [:]
        for project in projects {
            for window in project.windows {
                if let sid = window.opencodeSessionId, children.contains(sid) {
                    found[sid] = BackgroundJobWindow(project: project.tmuxSession, index: window.index, name: window.name)
                }
            }
        }
        childWindows = found
        let ids = Set(found.keys)
        if ids != openableChildIDs { openableChildIDs = ids }
        windowsKnown = true
    }

    /// True while at least one holder has asked for auto-refresh.
    var isAutoRefreshing: Bool { autoRefreshHolders > 0 }

    /// Take a hold on the 10 s poll and the `delegate.updated` refetch. The
    /// store is shared (the chat screen holds it for task-row status, the
    /// Background jobs sheet holds it while open), so this is reference-counted:
    /// the poll starts on the first hold and runs until the last is released.
    /// Every call must be balanced by one `stopAutoRefresh()`.
    func startAutoRefresh() {
        autoRefreshHolders += 1
        guard autoRefreshHolders == 1 else { return }
        updatesSubscription = eventStore?.delegateJobUpdates
            .receive(on: DispatchQueue.main)
            .sink { [weak self] update in
                Task { @MainActor in
                    guard let self else { return }
                    if self.apply(update) { await self.refresh() }
                }
            }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                // Re-bound every pass, so a store nobody holds any more ends
                // the loop instead of leaving it ticking on a nil.
                guard let self else { return }
                await self.refresh()
                try? await Task.sleep(nanoseconds: Self.pollIntervalNanoseconds)
            }
        }
    }

    /// Release one hold; the poll is torn down when the last one goes. Extra
    /// calls never take the count below zero.
    func stopAutoRefresh() {
        guard autoRefreshHolders > 0 else { return }
        autoRefreshHolders -= 1
        guard autoRefreshHolders == 0 else { return }
        pollTask?.cancel()
        pollTask = nil
        updatesSubscription?.cancel()
        updatesSubscription = nil
    }

    /// Stop a running or paused job. THROWS when the box refuses or cannot be
    /// reached, so the caller can tell the user why; refreshes on success.
    func stop(_ jobId: String) async throws {
        try await api.delegateStop(id: jobId)
        await refresh()
    }
}
