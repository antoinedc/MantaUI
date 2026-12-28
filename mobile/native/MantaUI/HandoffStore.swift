import Foundation
import Combine
import SwiftUI

// ===========================================================================
// Handoff — the per-chat store (one-conversation spec 2026-12-25 §4, §8).
//
// One store per open chat. It mirrors the box's handoff records for that
// session (`handoff:list`, refreshed on every `handoff` bus frame and on every
// reconnect), makes the calls a press or a send needs (`handoff:create` /
// `start` / `dismiss`) and turns a committed replacement into a switch to the
// successor. The thread's row and the composer's pause are NOT here: they come
// from `thread:get` (ChatSessionStore); the records only draw the row of a box
// without `handoff-run-1`.
// ===========================================================================

@MainActor
final class HandoffStore: ObservableObject {

    /// Every record this chat knows, by id: the box's list for the session.
    @Published private(set) var records: [String: HandoffRecord] = [:]
    /// The box has answered `handoff:list` at least once.
    @Published private(set) var loadedRecords = false
    /// The carried-over context block, expanded.
    @Published private(set) var expandedIDs: Set<String> = []
    @Published private(set) var links: HandoffLinks?
    @Published private(set) var continuation: HandoffContinuation?
    @Published private(set) var mode: HandoffMode?
    @Published private(set) var modeError: String?
    @Published private(set) var previous: [HandoffPreviousEntry] = []
    @Published private(set) var titles: [String: String] = [:]
    /// A create (`/handoff`, "Hand off") is in flight.
    @Published private(set) var creating = false

    let sessionId: String
    private let api: MantaAPIClient
    private let eventStore: MantaEventStore
    private let capabilities: BoxCapabilitiesStore
    /// How the retry of an unanswered first read waits (nanoseconds); a test replaces it to see the delays.
    private let wait: @Sendable (UInt64) async -> Void

    /// A committed replacement while this chat shows the predecessor.
    var onSwitchToSuccessor: ((String) -> Void)?
    /// A visible one-line result or failure.
    var onHint: ((String) -> Void)?

    private var cancellables = Set<AnyCancellable>()
    private var started = false
    private var refreshing = false
    private var refreshAgain = false
    private var didSwitch = false
    /// Records with a call in flight: a second press or send makes no second call.
    private var busyIDs: Set<String> = []
    private var lastWalkedLinks: HandoffLinks?
    private var walkGeneration = 0
    private var titlesLoaded = false
    /// Until the box has answered, a failed read is retried on a short backoff:
    /// nothing else would, so a single dropped request at open left the screen
    /// without links (and so without "Previous sessions") until the next bus
    /// frame or reconnect.
    private var loadRetries = 0

    init(sessionId: String, api: MantaAPIClient, eventStore: MantaEventStore,
         capabilities: BoxCapabilitiesStore = .shared,
         wait: @escaping @Sendable (UInt64) async -> Void = { _ = try? await Task.sleep(nanoseconds: $0) }) {
        self.sessionId = sessionId
        self.api = api
        self.eventStore = eventStore
        self.capabilities = capabilities
        self.wait = wait
    }

    // MARK: - Lifecycle

    /// Subscribe to the bus + reconnects and load the box's view. Idempotent.
    func start() {
        guard !started else { return }
        started = true
        eventStore.handoffUpdates
            .receive(on: DispatchQueue.main)
            .sink { [weak self] event in self?.handle(event) }
            .store(in: &cancellables)
        // A reconnect may have missed frames: re-read rather than assume.
        eventStore.$connectionState
            .dropFirst()
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in
                if case .connected = state { self?.refresh() }
            }
            .store(in: &cancellables)
        refresh()
        Task { await loadMode() }
    }

    // MARK: - Derived

    /// The armed preamble ("Carried-over context — sent with the next message"),
    /// shown until the box clears it on the first accepted message.
    var armedPreamble: String? {
        continuation?.hasPreamble == true ? continuation?.preamble : nil
    }

    /// The box keeps a continued conversation as one (`handoff-thread-1`).
    private var threaded: Bool { capabilities.has(.handoffThread) == true }

    /// The "Carried-over context" block; a box that keeps one conversation has none.
    var carriedContext: String? { threaded ? nil : armedPreamble }

    /// The "Previous sessions" rows.
    var listedPrevious: [HandoffPreviousEntry] { HandoffPrevious.listed(previous, threaded: threaded) }

    /// The notice at the top of a successor.
    var notice: HandoffPrevious.Notice? {
        let tokens = records.values
            .first { $0.successorId == sessionId && $0.how == HandoffHow.clear.rawValue }?
            .contextTokens
        return HandoffPrevious.notice(links: links, title: { [titles] in titles[$0] }, handedOffTokens: tokens,
                                      threaded: threaded)
    }

    func title(for sessionId: String) -> String {
        if let known = titles[sessionId] { return known }
        if let named = previous.first(where: { $0.sessionId == sessionId })?.title { return named }
        return "Previous session"
    }

    /// The row text for a "Previous sessions" entry (desktop's wording: the
    /// session's name, "Untitled session" when it has none, "Branched from …").
    func label(for entry: HandoffPreviousEntry) -> String {
        HandoffPrevious.label(entry, fallbackTitle: titles[entry.sessionId])
    }

    /// The title a previous session opens under.
    func openTitle(for entry: HandoffPreviousEntry) -> String {
        HandoffPrevious.displayTitle(entry, fallbackTitle: titles[entry.sessionId])
    }

    func isExpanded(_ id: String) -> Bool { expandedIDs.contains(id) }

    func toggleExpanded(_ id: String) {
        if !expandedIDs.insert(id).inserted { expandedIDs.remove(id) }
    }

    // MARK: - Refresh / reconcile

    func refresh() {
        if refreshing { refreshAgain = true; return }
        refreshing = true
        Task {
            repeat {
                refreshAgain = false
                // A background re-read: a failure keeps what is on screen and the
                // next frame or reconnect tries again.
                let known = Set(records.keys)
                if let result = try? await api.handoffList(sessionId: sessionId) {
                    loadRetries = 0
                    apply(result, known: known)
                }
            } while refreshAgain
            refreshing = false
            retryUnloadedRead()
        }
    }

    /// A read that never succeeded is tried again (2s, 4s, 8s, then it is left to
    /// the next frame / reconnect / opening the actions sheet).
    private func retryUnloadedRead() {
        guard !loadedRecords, loadRetries < 3 else { return }
        loadRetries += 1
        let delay = UInt64(1_000_000_000) << UInt64(loadRetries)
        Task {
            await wait(delay)
            refresh()
        }
    }

    private func apply(_ result: HandoffListResult, known: Set<String>) {
        var next = records
        for id in HandoffReconcile.vanished(viewing: sessionId, cached: records, known: known, listed: result.records) {
            next[id] = nil
        }
        for record in result.records { next[record.id] = record }
        records = next
        loadedRecords = true
        links = result.links
        continuation = result.continuation

        if case .switchTo(let successor) = HandoffReconcile.action(viewing: sessionId, links: result.links) {
            fireSwitch(successor)
        }
        for record in result.records { reconcile(record.commit) }
        buildPrevious(from: result)
    }

    private func handle(_ event: HandoffBusEvent) {
        let relevant = event.fromSessionId == sessionId || event.successorId == sessionId || records[event.id] != nil
        guard relevant else { return }
        if var known = records[event.id] {
            known.state = event.state
            if let successor = event.successorId { known.successorId = successor }
            if let how = event.how { known.how = how }
            if let disposition = event.disposition { known.disposition = disposition }
            records[event.id] = known
        }
        reconcile(event.commit)
        refresh()
    }

    private func reconcile(_ commit: HandoffCommit) {
        if case .switchTo(let next) = HandoffReconcile.action(viewing: sessionId, commit: commit) {
            fireSwitch(next)
        }
    }

    private func fireSwitch(_ successor: String) {
        guard !didSwitch else { return }
        didSwitch = true
        onSwitchToSuccessor?(successor)
    }

    // MARK: - Actions

    /// `/handoff [goal]` and "Hand off". A box with `handoff-run-1` starts by itself at once (or when the turn under
    /// way ends); an older one writes a suggestion to hand off from.
    func create(trigger: String, goal: String? = nil) {
        guard !creating else { return }
        creating = true
        Task {
            defer { creating = false }
            if capabilities.has(.handoffRun) == nil { await capabilities.refresh() }
            let starts = capabilities.has(.handoffRun) == true
            do {
                let record = try await api.handoffCreate(sessionId: sessionId, trigger: trigger, action: "suggest",
                                                         goal: goal, start: starts)
                records[record.id] = record
                if !starts { onHint?("Preparing a handoff prompt…") }
            } catch {
                onHint?(HandoffFailure.message(error, doing: "Couldn't start a handoff"))
            }
        }
    }

    /// "Hand off" on a suggestion: the text already written, replacing this session.
    func handOff(recordId: String) {
        guard busyIDs.insert(recordId).inserted else { return }
        Task {
            defer { busyIDs.remove(recordId) }
            do {
                let updated = try await api.handoffStart(id: recordId, how: .clear, disposition: .send)
                records[updated.id] = updated
                reconcile(updated.commit)
            } catch {
                onHint?(HandoffFailure.message(error, doing: "Couldn't start the handoff"))
                if HandoffFailure.isAlreadyStarted(error) { refresh() }
            }
        }
    }

    /// A message was sent with `row` at the end of the thread: a suggestion is dismissed, and a failed row leaves
    /// without turning later suggestions off.
    func messageSent(row: HandoffThreadState?) {
        guard let row, row.state == .suggested || row.state == .failed,
              busyIDs.insert(row.id).inserted else { return }
        Task {
            defer { busyIDs.remove(row.id) }
            do {
                records[row.id] = try await api.handoffDismiss(id: row.id, silence: row.state == .suggested)
            } catch {
                onHint?(HandoffFailure.message(error, doing: "Couldn't dismiss the handoff line"))
            }
        }
    }

    // MARK: - Mode (§9)

    func loadMode() async {
        guard let config = try? await api.configGet() else { return }
        mode = HandoffMode.from(config: config)
    }

    /// Persist the three-way mode over `config:update`; a failure reverts the
    /// control and says so.
    func setMode(_ next: HandoffMode) {
        guard next != mode else { return }
        let old = mode
        mode = next
        modeError = nil
        Task {
            do {
                _ = try await api.configUpdate(["handoffMode": next.rawValue])
            } catch {
                mode = old
                modeError = "Couldn't change handoff mode — check the connection"
            }
        }
    }

    // MARK: - Previous sessions (§9)

    /// The "Previous sessions" list. A box that sends `chain.predecessors` (nearest
    /// first, branch origin last, titles and deletions included) is read as is —
    /// one request, rebuilt on every refresh. An older box without it falls back to
    /// the one-request-per-hop walk of the replacement links.
    private func buildPrevious(from result: HandoffListResult) {
        if let chain = result.chain {
            walkGeneration += 1 // a walk still in flight must not overwrite this
            lastWalkedLinks = result.links
            let entries = HandoffPrevious.entries(chain: chain)
            if entries != previous { previous = entries }
            if entries.contains(where: { $0.title == nil }) { Task { await loadTitlesIfNeeded() } }
            return
        }
        walkPreviousIfNeeded(result.links)
    }

    /// Walk the replacement chain backwards (one `handoff:list` per hop, bounded
    /// and cycle-safe). Only when this session's own links changed — not on every
    /// frame — and a hop that failed is not remembered as walked, so the next
    /// refresh tries it again instead of keeping a short list for good.
    private func walkPreviousIfNeeded(_ newLinks: HandoffLinks?) {
        guard newLinks != lastWalkedLinks else { return }
        lastWalkedLinks = newLinks
        walkGeneration += 1
        let generation = walkGeneration
        guard let newLinks else {
            previous = []
            return
        }
        Task {
            var lineage: [(sessionId: String, links: HandoffLinks?)] = [(sessionId, newLinks)]
            var visited: Set<String> = [sessionId]
            var cursor = newLinks.replaces
            var complete = true
            while let id = cursor, !id.isEmpty, !visited.contains(id), lineage.count < 25 {
                visited.insert(id)
                let hop = (try? await api.handoffList(sessionId: id))?.links
                if hop == nil { complete = false }
                lineage.append((id, hop))
                cursor = hop?.replaces
            }
            guard generation == walkGeneration else { return }
            if !complete { lastWalkedLinks = nil }
            previous = HandoffPrevious.entries(lineage: lineage)
            await loadTitlesIfNeeded()
        }
    }

    /// Titles for sessions the box sent no title for, fetched once from the
    /// session list. Best effort: an unknown title reads "Untitled session".
    func loadTitlesIfNeeded() async {
        guard !titlesLoaded, links?.replaces != nil || links?.branchedFrom != nil || !previous.isEmpty else { return }
        titlesLoaded = true
        guard let sessions = try? await api.listSessions() else {
            titlesLoaded = false
            return
        }
        var map: [String: String] = [:]
        for session in sessions {
            if let title = session.title, !title.isEmpty { map[session.id] = title }
        }
        titles = map
    }
}
