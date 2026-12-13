import Combine
import Foundation

// ===========================================================================
// Background receipts — the live list behind the Background disclosure (chat
// screen: one conversation's chain; session list: the box's orphan failures).
//
// The consistency rules (pages, stale replies, errors, older boxes) are the pure
// `BackgroundHistoryState`; this store only drives it: it reads page one on open,
// on coming back to the foreground, on every (re)connect and on every
// `background.changed` hint for its scope, pages older receipts on demand (or
// automatically while the transcript shows prompts older than the loaded
// receipts), and reads a receipt's original text when its row is opened.
//
// Nothing here is polled: the hint, the reconnect and the foreground are the
// triggers, and every one of them is a re-read (no body travels in a hint).
// ===========================================================================

@MainActor
final class BackgroundReceiptsStore: ObservableObject {

    @Published private(set) var state: BackgroundHistoryState
    /// message id → the compact row of a prompt the box confirmed came from a background source. Republished
    /// only when it changed, so the transcript is not re-mapped for a list refresh that moved no prompt.
    @Published private(set) var sources: [String: BackgroundSourceRow] = [:]

    private let api: any BackgroundAPI
    private var cancellables = Set<AnyCancellable>()
    private var bound = false
    private var refreshRunning = false
    private var refreshQueued = false
    /// The oldest transcript message on screen (UTC ms): receipts down to it are loaded automatically.
    private var transcriptFloorMs: Double?

    init(scope: BackgroundScope, api: any BackgroundAPI) {
        self.state = BackgroundHistoryState(scope: scope)
        self.api = api
    }

    var scope: BackgroundScope { state.scope }

    /// Listen to the event stream: a hint for this scope, and every (re)connect, re-read the list. Idempotent.
    func bind(eventStore: MantaEventStore) {
        guard !bound else { return }
        bound = true
        eventStore.backgroundChanges
            .receive(on: DispatchQueue.main)
            .sink { [weak self] hint in
                Task { @MainActor in
                    guard let self, hint.affects(self.scope) else { return }
                    await self.refresh()
                }
            }
            .store(in: &cancellables)
        eventStore.$connectionState
            .removeDuplicates()
            .dropFirst()
            .filter { $0 == .connected }
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                Task { @MainActor in await self?.refresh() }
            }
            .store(in: &cancellables)
    }

    // MARK: Reads

    /// Re-read page one. Overlapping calls coalesce into one re-run; the rows already shown are never cleared by a
    /// failed read.
    func refresh() async {
        if refreshRunning {
            refreshQueued = true
            return
        }
        refreshRunning = true
        defer { refreshRunning = false }
        repeat {
            refreshQueued = false
            await readFirstPage()
        } while refreshQueued
        await pageWhileWanted()
    }

    /// The next older page (the list's end came into view, or the Retry button).
    func loadMore() async {
        guard let ticket = state.beginLoadMore() else { return }
        await readOlderPage(ticket)
        // A refresh may have made this read stale or left rows to read again: carry that on.
        if state.isRevalidating { await pageWhileWanted() }
    }

    /// The original text of one receipt (its row was opened, or Retry).
    func loadDetail(_ id: String) async {
        guard let epoch = state.beginDetail(id) else { return }
        let scope = state.scope
        let outcome: BackgroundOutcome<BackgroundDetailReply>
        do {
            outcome = .reply(try await api.backgroundDetail(BackgroundDetailInput(sessionId: scope.sessionId, id: id)))
        } catch {
            NSLog("[background] detail read failed for %@: %@", id, String(describing: error))
            outcome = BackgroundOutcome<BackgroundDetailReply>.from(error: error)
        }
        state.finishDetail(id, epoch: epoch, outcome)
    }

    /// The oldest message the transcript shows moved (the window widened): load receipts that far back.
    func setTranscriptFloor(_ ms: Double?) {
        guard ms != transcriptFloorMs else { return }
        transcriptFloorMs = ms
        guard state.wantsAutoPage(transcriptFloorMs: ms) else { return }
        Task { await pageWhileWanted() }
    }

    // MARK: Private

    private func readFirstPage() async {
        let ticket = state.beginRefresh()
        let scope = state.scope
        let outcome: BackgroundOutcome<BackgroundListReply>
        do {
            outcome = .reply(try await api.backgroundList(BackgroundListInput(sessionId: scope.sessionId, before: nil)))
        } catch {
            NSLog("[background] list read failed: %@", String(describing: error))
            outcome = BackgroundOutcome<BackgroundListReply>.from(error: error)
        }
        state.finishRefresh(ticket, outcome)
        publishSources()
    }

    private func readOlderPage(_ ticket: BackgroundHistoryState.Ticket) async {
        let scope = state.scope
        let outcome: BackgroundOutcome<BackgroundListReply>
        do {
            outcome = .reply(try await api.backgroundList(BackgroundListInput(sessionId: scope.sessionId, before: ticket.cursor)))
        } catch {
            NSLog("[background] older page read failed: %@", String(describing: error))
            outcome = BackgroundOutcome<BackgroundListReply>.from(error: error)
        }
        state.finishLoadMore(ticket, outcome)
        publishSources()
    }

    /// Older pages the transcript or an unloaded failure asks for, one after another, within the state's budget.
    private func pageWhileWanted() async {
        while state.wantsAutoPage(transcriptFloorMs: transcriptFloorMs),
              let ticket = state.beginLoadMore(automatic: true) {
            await readOlderPage(ticket)
        }
    }

    private func publishSources() {
        let next = BackgroundTranscriptSources.rows(from: state.items)
        if next != sources { sources = next }
    }
}
