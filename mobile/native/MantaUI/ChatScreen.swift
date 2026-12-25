import SwiftUI
import Combine
import UIKit
import UserNotifications
import MessagingUI

// ===========================================================================
// S4 — chat screen wired to live data (BET-596).
//
// Replaces the SessionListView tap target (was a placeholder). This screen
// binds to a ChatSessionStore (live transcript + status + todos + context +
// answerable permissions/questions) and renders through the EXISTING
// TranscriptComponents (§8/§8a): there is no second transcript renderer.
//
// The transcript container is MessagingUI `TiledView` (UICollectionView-backed),
// fed a snapshot of `store.rows`.
// Subagent rows PUSH a live child
// screen via NavigationStack (parent scroll untouched; BET-576 binds the child
// to the same observable source).
//
// No colour/spacing/radius/size/weight literal; every value resolves through
// the generated tokens.
// ===========================================================================

// ===========================================================================
// BET-752 task 3 — which region the session-loading branch renders.
//
// The transcript skeleton (`ChatLoadingSkeleton`) — NOT the full-screen mark
// loader (`MantaLoader`) — is the loading state. Kept as a pure decision at
// file scope so a unit test can pin the wiring without rendering a SwiftUI
// hierarchy.
// ===========================================================================
enum ChatLoadingMode { case skeleton; case content }

func chatLoadingMode(isLoading: Bool) -> ChatLoadingMode {
    isLoading ? .skeleton : .content
}

/// Pure decision behind the branch-freshness poll (BET-747 gap #13). The chat
/// polls the branch every 15 s while it is in front and the app is active, and
/// refreshes on submit, so a terminal-side `git checkout` reflects within one tick. Extracted at file
/// scope so the tick decision is unit-testable with an injected clock without
/// rendering a SwiftUI hierarchy.
enum BranchFreshnessPolicy {
    /// The branch-poll cadence (the poll runs only while the app is active and the chat is in front).
    static let pollInterval: TimeInterval = MantaPollPolicy.branchSeconds

    /// Whether a tick at `now` warrants a refetch, given `lastFetch`. No prior
    /// fetch always refetches; otherwise a tick refetches once the interval has
    /// elapsed. (A submit unconditionally refetches — see `shouldRefresh`.)
    static func shouldRefetchAfterTick(now: Date, lastFetch: Date?) -> Bool {
        guard let lastFetch else { return true }
        return now.timeIntervalSince(lastFetch) >= pollInterval
    }

    /// Whether a branch refresh is warranted for the given trigger. A submit —
    /// a turn just started running, so the next message may land on a
    /// freshly-checked-out branch — ALWAYS refetches, even if the 5s interval
    /// has not yet elapsed. A tick (no submit) follows `shouldRefetchAfterTick`.
    static func shouldRefresh(didSubmit: Bool, now: Date, lastFetch: Date?) -> Bool {
        if didSubmit { return true }
        return shouldRefetchAfterTick(now: now, lastFetch: lastFetch)
    }
}

/// Head-first truncation for a branch label (BET-821). The TAIL of a branch
/// name is what distinguishes it (`…/BET-781-very-long`, never the front), so
/// when the name no longer fits it is the leading namespace that gets dropped.
/// Extracted at file scope so the rule is unit-testable without a SwiftUI
/// hierarchy, mirroring `BranchFreshnessPolicy`.
enum BranchLabel {
    /// Shorten `branch` to at most `maxChars`, keeping the distinguishing tail
    /// and gaining a leading ellipsis. Returns the branch unchanged when it
    /// already fits, and the empty string unchanged.
    static func display(_ branch: String, maxChars: Int = 28) -> String {
        guard !branch.isEmpty else { return "" }
        if branch.count <= maxChars { return branch }
        // Reserve one character for the leading ellipsis; keep the tail.
        let keep = max(1, maxChars - 1)
        return "…" + branch.suffix(keep)
    }
}

/// The BET-627 overflow-sheet items that present a card of their own.
///
/// Attaching is NOT one of them: the composer carries its own paperclip, so a
/// second entry point in the overflow sheet was a duplicate of a control that
/// is already one tap away, in a sheet you have to open first.
private enum OverflowDestination: String, Identifiable {
    case schedules
    case secrets
    case artifacts
    case webhooks

    var id: String { rawValue }
}

/// The provider the Reconnect button on a send-error line opens in Accounts. The
/// id is the one `AccountsScreen(focusProvider:)` accepts (`claude`, `codex`, `kimi`).
private struct ChatCardReconnectTarget: Identifiable {
    let provider: String
    var id: String { provider }
}

/// A rename in progress (the overflow sheet's Rename row → `SessionRenameSheet`).
private struct ChatRenameTarget: Identifiable {
    let project: String
    let index: Int
    let initialName: String
    var id: Int { index }
}

/// A navigation push waiting for the sheet that triggered it to finish
/// dismissing. The tap handler records the destination here and dismisses the
/// sheet; the push itself runs from that sheet's `onDismiss:` — the one point
/// at which the dismissal is guaranteed complete, so the push can neither be
/// swallowed by the transition nor need a timed delay.
private enum PendingPush {
    case subagent(SubagentSession)
    case session(SessionOpenTarget)
    case previous(PreviousSessionRoute)

    func perform(on path: Binding<NavigationPath>) {
        switch self {
        case .subagent(let agent): path.wrappedValue.append(agent)
        case .session(let target): path.wrappedValue.append(target)
        case .previous(let route): path.wrappedValue.append(route)
        }
    }
}

/// Thin wrapper that owns WHICH opencode session the screen is showing.
///
/// Clearing a session does not end the conversation on screen — it starts a new
/// opencode session in the same tmux window, and the user expects to stay
/// exactly where they are with an empty transcript. The stores are built from
/// the session id, so the id has to live one level ABOVE them: swapping it here
/// rebuilds the content view (and its stores) in place. Popping back to the
/// list instead, which is what this did before, both lost the user's place and
/// left them reopening the OLD session id from a stale list.
///
/// A handoff does NOT change this identity: the conversation is one, and the
/// content view's store moves to the new session in place.
struct ChatScreen: View {
    let sessionId: String
    let title: String
    let projectName: String
    @ObservedObject var eventStore: MantaEventStore
    @Binding var path: NavigationPath
    @State private var currentSessionId: String?
    /// The session this screen was opened on, and the conversation it belongs to: a window list that moves on to
    /// the conversation's next session must not rebuild the screen.
    @State private var openedSessionId: String?
    @State private var threadId: String?
    @EnvironmentObject private var sessionStore: SessionListStore
    /// "Quote in new session" composer seed, forwarded to the content screen
    /// (BET-1353). Empty for every normal open.
    let seed: String?
    /// A "start a new session with this" draft (the create flow): seeds the
    /// composer ONCE, when the screen first opens. A clear or handoff swap (which
    /// rebuilds the content below) never re-applies it.
    var draft: NewSessionDraft? = nil
    /// Opened from the talk bar's text: the composer is ready to type in.
    var focusComposer = false
    /// The app's one capability reader (owned by `MantaAppRoot`).
    @EnvironmentObject private var capabilities: BoxCapabilitiesStore

    var body: some View {
        let sid = currentSessionId ?? openedSessionId ?? sessionId
        ChatScreenContent(
            sessionId: sid,
            title: title,
            projectName: projectName,
            eventStore: eventStore,
            capabilities: capabilities,
            path: $path,
            // The old session is no longer on screen: drop its heavy-frame focus (the content's own release only
            // runs when the screen is popped, and an id swap is not a pop).
            onCleared: { oldId, newId in
                VoiceOutbox.shared.reassign(from: oldId, to: newId)
                eventStore.clearFocus(owner: sid)
                threadId = nil
                currentSessionId = newId
            },
            seed: seed ?? "",
            draft: currentSessionId == nil ? draft : nil,
            focusComposer: currentSessionId == nil && focusComposer
        )
        .id(sid)
        .onAppear {
            guard openedSessionId == nil else { return }
            openedSessionId = sessionId
            threadId = sessionStore.window(forSessionID: sessionId)?.window.threadId
        }
        .onChange(of: sessionId) { _, newId in
            let next = sessionStore.window(forSessionID: newId)?.window.threadId
            if let next, next == (threadId ?? sid) { return }
            threadId = next
            currentSessionId = newId
        }
    }
}

/// What the screen does as the conversation's parts are learned and as it continues in a new session.
private struct ThreadFollowing: ViewModifier {
    @ObservedObject var store: ChatSessionStore
    let tokens: Tokens
    /// A route naming an earlier part is this chat's once its parts are known.
    let onParts: () -> Void
    let onMoved: (String, String) -> Void

    func body(content: Content) -> some View {
        content
            .onChange(of: store.threadSessionIDs) { _, _ in onParts() }
            .onChange(of: store.sessionId) { old, new in onMoved(old, new) }
            // A jump that landed inside a handoff message opens it.
            .sheet(item: $store.handoffToOpen) { row in
                HandoffMessageSheet(text: row.text ?? "", tokens: tokens)
            }
    }
}

/// The stores that describe ONE session of the conversation on screen. They are replaced when the conversation
/// continues in a new session; the transcript store and the composer stay.
@MainActor
struct ChatSessionStores {
    let model: ChatModelStore
    /// The multi-account seat list + THIS conversation's seat (spec §7a).
    let accounts: AccountsStore
    /// Background jobs: the overflow sheet's entry and the task rows' status (spec §5).
    let jobs: BackgroundJobsStore
    /// Handoff records, cards, mode and reconciliation (auto-handoff).
    let handoff: HandoffStore
    /// The background-job approval card (WS02 F5).
    let approval: ChatCardApprovalStore
    /// Is this session a read-only background job? The BOX decides (WS02 F6).
    let jobOwnership: ChatCardJobOwnershipStore

    init(sessionId: String, api: MantaAPIClient, eventStore: MantaEventStore, capabilities: BoxCapabilitiesStore) {
        model = ChatModelStore(sessionId: sessionId, api: api)
        accounts = AccountsStore(api: api, sessionId: sessionId, eventStore: eventStore)
        jobs = BackgroundJobsStore(api: api, sessionId: sessionId, eventStore: eventStore)
        handoff = HandoffStore(sessionId: sessionId, api: api, eventStore: eventStore)
        approval = ChatCardApprovalStore(
            sessionId: sessionId,
            api: api,
            requests: eventStore.delegateApprovalRequests.eraseToAnyPublisher()
        )
        jobOwnership = ChatCardJobOwnershipStore(sessionId: sessionId, api: api, capabilities: capabilities)
    }

    /// Stop polling and drop the screen callbacks: a late answer about this session must not show on the next.
    func retire() {
        accounts.stop()
        jobs.stopAutoRefresh()
        approval.stop()
        approval.onHint = nil
        jobOwnership.onHint = nil
        jobOwnership.onPolicy = nil
        handoff.onHint = nil
        handoff.onDraft = nil
        handoff.onOpenBranch = nil
        handoff.onSwitchToSuccessor = nil
    }
}

@MainActor
final class ChatSessionScope: ObservableObject {
    private(set) var stores: ChatSessionStores
    private let make: @MainActor (String) -> ChatSessionStores
    private var forwarding: Set<AnyCancellable> = []

    init(sessionId: String, make: @escaping @MainActor (String) -> ChatSessionStores) {
        self.make = make
        self.stores = make(sessionId)
        forward()
    }

    /// The conversation continues in `sessionId`; the model and plan choice go with it.
    func move(to sessionId: String) {
        stores.retire()
        stores.model.rebind(to: sessionId)
        objectWillChange.send()
        stores = make(sessionId)
        forward()
    }

    /// The screen observes this one object for all of them.
    private func forward() {
        forwarding = []
        let changes = [
            stores.model.objectWillChange.eraseToAnyPublisher(),
            stores.accounts.objectWillChange.eraseToAnyPublisher(),
            stores.jobs.objectWillChange.eraseToAnyPublisher(),
            stores.handoff.objectWillChange.eraseToAnyPublisher(),
            stores.approval.objectWillChange.eraseToAnyPublisher(),
            stores.jobOwnership.objectWillChange.eraseToAnyPublisher(),
        ]
        for change in changes {
            change.sink { [weak self] _ in self?.objectWillChange.send() }.store(in: &forwarding)
        }
    }
}

/// The box client of ONE chat screen. `ChatScreenContent.init` runs on every rebuild of the screen, so the client
/// is created lazily here and kept by a `@StateObject`: the Keychain is read once per screen, not per rebuild or per
/// `body`. Nothing published, so it never invalidates a view.
@MainActor
final class ChatAPIHolder: ObservableObject {
    private var cached: MantaAPIClient?

    var client: MantaAPIClient {
        if let cached { return cached }
        let made = MantaAPIClient.live()
        cached = made
        return made
    }
}

private struct ChatScreenContent: View {
    let title: String
    let projectName: String
    @ObservedObject var eventStore: MantaEventStore
    /// The app's one capability reader, handed to the screens this one pushes.
    let capabilities: BoxCapabilitiesStore
    @Binding var path: NavigationPath
    @StateObject private var store: ChatSessionStore
    /// The one box client of this screen (see `ChatAPIHolder`).
    @StateObject private var apiHolder: ChatAPIHolder
    @StateObject private var scope: ChatSessionScope
    private var modelStore: ChatModelStore { scope.stores.model }
    private var accountsStore: AccountsStore { scope.stores.accounts }
    private var jobsStore: BackgroundJobsStore { scope.stores.jobs }
    private var handoffStore: HandoffStore { scope.stores.handoff }
    private var approvalStore: ChatCardApprovalStore { scope.stores.approval }
    private var jobOwnership: ChatCardJobOwnershipStore { scope.stores.jobOwnership }
    /// Loads `chatAutoAllow` (trust mode) from the box via `config:get` and
    /// persists it over the store's own `config:update` path (BET-748). This is
    /// the chat surface's window into the same settings the Settings screen
    /// renders — no second `config:get`.
    @StateObject private var settingsStore: MantaSettingsStore
    /// The plan-usage snapshot set (BET-824), polled every 60s while the chat
    /// is open. Feeds the composer dot, the usage sheet and the weekly banner.
    @StateObject private var usageStore: UsageStore
    /// The conversation-scoped voice-note playback engine (BET-1029). Owned
    /// ABOVE the transcript list — a player owned by a recycled cell would be
    /// destroyed by scrolling; this one survives it and plays one note at a
    /// time. Injected into the transcript via `Environment`.
    @StateObject private var voicePlayer: VoicePlaybackEngine
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var sessionStore: SessionListStore
    @EnvironmentObject private var navigator: MantaNavigator
    @State private var showOverflow = false
    /// Conversation search (WS06 M-06-1).
    @State private var showSearch = false
    /// A message the Artifacts card asked to jump to, opened once its sheet is gone
    /// (WS07 M-07-1 → the C2 `.message` route → F10).
    @State private var pendingArtifactJump: String?
    /// The Reconnect button of a pinned send-error line.
    @State private var reconnectTarget: ChatCardReconnectTarget?
    /// "Replace your draft with the pending message?" (Edit last over a non-empty draft).
    @State private var confirmingEditLast = false
    @State private var renameTarget: ChatRenameTarget?
    /// A rename waiting for the overflow sheet to finish dismissing.
    @State private var pendingRename: ChatRenameTarget?
    /// Context sheet — opened by tapping the context strip.
    @State private var showContextSheet = false
    /// Usage sheet — opened by tapping the composer's usage dot, or the weekly
    /// banner's Details.
    @State private var showUsageSheet = false
    /// One-per-session gate for the weekly ≥ 90% warning banner. Resets when
    /// the session changes (ChatScreenContent is rebuilt on a clear via `.id`).
    @State private var weeklyBannerShown = false
    @State private var branch: String?
    /// The session's working directory relative to the project root, shown
    /// alongside the branch capsule (BET-747).
    @State private var branchRelPath: String?
    /// When the branch was last fetched, so a 5s tick only refetches once the
    /// interval has elapsed (see `BranchFreshnessPolicy`).
    @State private var lastBranchFetch: Date?
    @State private var sessionWindow: (name: String, index: Int, cwd: String, worktree: String?, clearRoute: SessionClearRoute)?
    /// A dirty worktree the box asked about while deleting this session (the answer is sent back to `sessions:close`).
    @State private var deletePrompt: SessionWorktreePrompt?
    /// Which overflow-sheet item's card is presented (BET-627).
    @State private var overflowDestination: OverflowDestination?
    /// The artifact and routine cards under a reply.
    @StateObject private var replyCards = ReplyCardsContext()
    /// The run the Activity sheet is showing (spec §1.5). One sheet at a time:
    /// this is its own `.sheet(item:)`, presented only from a tap on the
    /// transcript (never while the overflow sheet is up).
    @State private var activityTarget: ActivityTarget?
    /// A push to perform once the sheet that requested it has dismissed (see
    /// `PendingPush`); flushed from both sheets' `onDismiss:`.
    @State private var pendingPush: PendingPush?
    /// Live scheduled-task count for the overflow sheet's badge (BET-627).
    @State private var scheduleCount = 0
    /// Drives MessagingUI's `TiledView` scroll layer: stays on the newest
    /// message as content streams and the composer/keyboard resize, and stops
    /// following the moment the user scrolls away. This replaces the whole
    /// hand-rolled geometry/keyboard/landing machinery.
    @State private var scrollPosition = TiledScrollPosition(
        autoScrollsToBottomOnAppend: true,
        scrollsToBottomOnReplace: true
    )
    /// The transcript rows are passed to `TiledView(items:)` as a snapshot of
    /// `store.rows`; MessagingUI diffs it internally, so there is no separate
    /// data source or change log to keep in sync (BET-1105).
    /// Whether the transcript has been scrolled up far enough that the round
    /// "scroll to bottom" control (rendered in ComposerView's model-selection
    /// row) should be shown. Driven purely by scroll geometry; it does not
    /// touch auto-follow, which stays constant so new messages pin smoothly.
    @State private var showScrollToBottom = false
    /// Tracks whether a blocking card was present on the last render, so the
    /// auto-scroll on card arrival fires ONCE per no-card → card transition
    /// (never per rebuild) and re-arms when a card leaves (BET-1214).
    @State private var wasBlockingCardPresent = false

    /// Measured height of the floating bottom bar (cards + composer), fed to
    /// the transcript's `additionalContentInset` bottom inset so the newest
    /// message rests above the whole floating stack, not just the composer.
    @State private var bottomBarHeight: CGFloat = 0

    /// Measured height of the composer's glass input box alone (plus the
    /// composer's own bottom padding), reported by `ComposerView` via
    /// `onGlassBoxHeightChange`. Used to size the under-composer scrim so its
    /// fade starts at the glass box's top edge — not at the top of the whole
    /// bottom stack (pinned cards / jump-to-bottom chip / picker anchors sit
    /// above the glass box and must stay undimmed).
    @State private var composerGlassHeight: CGFloat = 0

    /// The composer draft + attachment chips, owned HERE so features outside
    /// ComposerView (quote, handoff, a new-session draft, …) can put things into
    /// it through one API (C3), and passed down to ComposerView as bindings
    /// (BET-1353). Seeded from `seed` ("quote in new session" fork) and the
    /// new-session `draft`; it stays through a handoff with everything in it.
    @StateObject private var composer: ComposerTextController

    /// Focus for the composer field. Lifter to this level (from ComposerView's
    /// internal `@FocusState`) so a quote action can focus the composer after
    /// prepending (BET-1353).
    @FocusState private var composerFocused: Bool
    private let focusComposer: Bool

    /// How far the under-composer scrim reaches past the safe area, so content
    /// scrolling into the home-indicator strip stays dimmed too.
    private static let scrimOverhang: CGFloat = 44

    /// Called with the old and NEW session id after a clear, so the wrapper can swap it.
    let onCleared: (String, String) -> Void
    /// The box client bound to this session's paired server. Shared by the stores and used by the plan card to
    /// build the deterministic plan-page URL. Created once per screen, not per rebuild.
    private var api: MantaAPIClient { apiHolder.client }
    /// The navigation depth this screen appeared at: the screen is really gone (popped), not just covered by a
    /// pushed subagent screen, when the path is shallower than this.
    @State private var appearDepth = 0

    init(sessionId: String, title: String, projectName: String, eventStore: MantaEventStore, capabilities: BoxCapabilitiesStore, path: Binding<NavigationPath>, onCleared: @escaping (String, String) -> Void, seed: String = "", draft: NewSessionDraft? = nil, focusComposer: Bool = false) {
        self.focusComposer = focusComposer
        self.title = title
        self.projectName = projectName
        self.eventStore = eventStore
        self.capabilities = capabilities
        self._path = path
        self.onCleared = onCleared
        // Seed the composer draft for a "quote in new session" fork (BET-1353);
        // empty for every normal open, which leaves the draft empty.
        // The StateObject autoclosure runs once per screen identity, so a
        // re-render of this struct never re-seeds the draft.
        _composer = StateObject(wrappedValue: ComposerTextController(
            text: seed,
            attachments: [],
            draft: draft
        ))
        // Lazy: nothing is read from the Keychain here. The `StateObject` autoclosures below run once per screen
        // identity and are the only callers of `holder.client`.
        let holder = ChatAPIHolder()
        _apiHolder = StateObject(wrappedValue: holder)
        // The app's one capability reader, shared by the chat store and the job check.
        _store = StateObject(wrappedValue: ChatSessionStore(
            sessionId: sessionId,
            eventStore: eventStore,
            api: holder.client,
            widgetLiveStore: WidgetLiveStore.shared,
            capabilities: capabilities
        ))
        _scope = StateObject(wrappedValue: ChatSessionScope(sessionId: sessionId) { id in
            ChatSessionStores(sessionId: id, api: holder.client, eventStore: eventStore, capabilities: capabilities)
        })
        _settingsStore = StateObject(wrappedValue: MantaSettingsStore())
        _usageStore = StateObject(wrappedValue: UsageStore(api: holder.client))
        _voicePlayer = StateObject(wrappedValue: VoicePlaybackEngine(api: holder.client))
    }

    private var tokens: Tokens { Tokens.scheme(colorScheme) }

    var body: some View {
        // ChatScreen is PUSHED within SessionListView's NavigationStack, so it
        // does not nest another stack (that would double the nav bar). The
        // subagent destination is registered against the enclosing stack here,
        // so a value-push keeps the parent in the stack (its scroll untouched)
        // and the child streams while open (BET-576).
        //
        // The lifecycle hooks live on the OUTER view, not inside the loading
        // branch: switching branch would otherwise fire onDisappear and stop
        // the permission poll, which `start()`'s run-once guard would then
        // refuse to restart.
        content
            .environmentObject(voicePlayer)
            // The composer's insertion API (C3) for everything this screen
            // presents (sheets inherit the environment).
            .environment(\.composerController, composer)
            // The live window name (a rename shows at once), else the title the
            // screen was opened with (WS04 M-04-3).
            .navigationTitle(sessionStore.window(forSessionID: store.sessionId)?.window.name ?? title)
            .navigationBarTitleDisplayMode(.inline)
            .mantaNavigationBarBackground(tokens)
            .toolbar {
                // Quick session switcher (WS04 M-04-6).
                ToolbarItem(placement: .topBarTrailing) {
                    Button { navigator.presentSwitcher(project: projectName) } label: {
                        Image(systemName: "rectangle.stack")
                    }
                    .accessibilityLabel("Switch session")
                }
                // Conversation search (WS06 M-06-1) — not on a read-only job's screen.
                if !store.isBackgroundJobReadOnly {
                    ToolbarItem(placement: .primaryAction) {
                        Button { showSearch = true } label: {
                            Image(systemName: "magnifyingglass")
                        }
                        .accessibilityLabel("Search conversations")
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button { showOverflow = true } label: {
                        Image(systemName: "ellipsis")
                    }
                    .accessibilityLabel("Session actions")
                }
            }
            .onAppear {
                if appearDepth == 0 { appearDepth = path.count }
                // Three independent fetches, all started together: the
                // transcript, the model list (previously not fetched until the
                // picker was opened, so the first open always stalled) and the
                // window/branch lookup.
                store.start()
                wireHandoff()
                handoffStore.start()
                restoreHandoffDraft()
                modelStore.load()
                modelStore.loadAgentsIfNeeded()
                seedPlanModeFromBox()
                Task { await settingsStore.load() }
                usageStore.start()
                accountsStore.start()
                jobsStore.startAutoRefresh()
                Task { await jobsStore.refresh() }
                MantaPushRouter.shared.visibleSessionID = store.sessionId
                MantaPushRouter.shared.visibleThreadIDs = store.threadSessionIDs
                UsageAlertsStore.shared.activeSessionId = store.sessionId
                Task { try? await api.reportFocus(sessionId: store.sessionId, visible: true) }
                clearDeliveredNotifications(for: store.sessionId)
                Task { await resolveWindowAndBranch() }
                wireChatCards()
                consumeMessageRoute()
                // A new-session draft whose attachments couldn't all be carried
                // over says so once (the notice is consumed).
                if let notice = composer.consumeSeedNotice() { store.actionHint = notice }
            }
            // The box's replacement chain, however many handoffs happened while this
            // chat was closed: recordings and held messages left under them belong here now.
            .onChange(of: handoffStore.previous, initial: true) { _, previous in
                VoiceOutbox.shared.adopt(previous, into: store.sessionId)
                store.adoptHeld(previous)
            }
            .task {
                guard focusComposer else { return }
                // A field focused while the screen is still sliding in doesn't take.
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                composerFocused = true
            }
            // Any successful insert/attach into the composer focuses it.
            .onChange(of: composer.focusRequest) { _, _ in
                composerFocused = true
            }
            // The composer takes no input while the session is a read-only job; while
            // it is still being checked typing stays possible (sends are held).
            .onAppear { composer.acceptsInput = !store.isBackgroundJobReadOnly }
            .onChange(of: store.isBackgroundJobReadOnly) { _, readOnly in
                composer.acceptsInput = !readOnly
                if readOnly { composerGlassHeight = 0 }
            }
            // A background job awaiting the user's go-ahead (pushed), a job whose
            // state changed, a reconnect, or coming back to the foreground: ask again.
            .onReceive(eventStore.delegateUpdates) { _ in
                Task { await jobOwnership.resolve() }
            }
            .onChange(of: eventStore.connectionState) { _, state in
                if state == .connected {
                    Task { await refreshChatCards() }
                    // A hint missed while disconnected is read now.
                    Task { await replyCards.delivered.refresh() }
                }
            }
            // Pending approvals are polled every 3 s while a turn runs and the chat is
            // in front (the pushed frame covers the common case).
            .onChange(of: approvalPollActive) { _, active in
                approvalStore.setPolling(active)
            }
            // A turn started, the job check is still unresolved, or the bar shows a
            // running job: re-resolve every 30 s so a missed `delegate.updated` heals.
            .task(id: jobOwnership.needsPolling) {
                guard jobOwnership.needsPolling else { return }
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 30_000_000_000)
                    guard !Task.isCancelled else { return }
                    await jobOwnership.resolve()
                }
            }
            // C2: a `.message` route aimed at this chat (search / artifacts jump).
            .onChange(of: navigator.pending) { _, _ in
                consumeMessageRoute()
            }
            .modifier(ThreadFollowing(store: store, tokens: tokens, onParts: threadChanged, onMoved: sessionMoved))
            // F10: the transcript must NOT follow the tail while a message is focused.
            .onChange(of: store.focusPhase) { _, phase in
                handleFocusPhase(phase)
            }
            .onDisappear {
                store.stop()
                // Popped (not covered by a pushed subagent screen): this chat no longer needs its heavy frames.
                if path.count < appearDepth { store.releaseFocus() }
                usageStore.stop()
                accountsStore.stop()
                jobsStore.stopAutoRefresh()
                MantaPushRouter.shared.visibleSessionID = nil
                MantaPushRouter.shared.visibleThreadIDs = []
                if UsageAlertsStore.shared.activeSessionId == store.sessionId { UsageAlertsStore.shared.activeSessionId = nil }
                approvalStore.stop()
                Task { try? await api.reportFocus(sessionId: nil, visible: false) }
            }
            // BET-977: the box mirrors opencode's LOCAL plan_enter/plan_exit via
            // the `planMode` frame. Route it into the session's ChatModelStore
            // through `setPlan` — the SAME entry point the Plan chip's tap uses,
            // so the value is persisted per-session identically and there is no
            // second persistence path. Published edge-triggers on change, so this
            // fires once per actual plan-mode switch.
            .onReceive(store.$planOn) { on in
                if let on { modelStore.setPlan(on) }
            }
            // Spec §5: a job record for a task's child session says whether that
            // task is still running, even when the child's own events were never
            // seen on this device; the job id links a `delegate` call to its job.
            // Feed both into the transcript store.
            .onReceive(jobsStore.$jobs) { jobs in
                var byChild: [String: String] = [:]
                var byID: [String: String] = [:]
                for job in jobs {
                    if let child = job.childSessionID, !child.isEmpty { byChild[child] = job.status }
                    byID[job.id] = job.status
                }
                store.updateJobStatuses(byChild: byChild, byID: byID)
            }
            // 15 s branch poll so a terminal-side checkout reflects within a tick (BET-747 gap #13). It runs only
            // while the app is active and the screen is in front: `.task` is cancelled when the screen disappears
            // and the id restarts it (with an immediate tick) when the app becomes active again.
            .task(id: scenePhase == .active) {
                guard MantaPollPolicy.shouldRun(sceneActive: scenePhase == .active) else { return }
                await pollBranch()
            }
            .task(id: store.cache?.staleAt) { await flipAtStaleAt() }
            // A submit starts a turn optimistically (`send()` sets running), so
            // refreshing the branch on the running edge covers "refresh on
            // submit" — the new message is written in `cwd`'s current branch
            // (which a terminal-side checkout just changed). Only the turn START
            // (running true) warrants it; the settle edge does not. The
            // submit-override decision is `BranchFreshnessPolicy.shouldRefresh`.
            .onChange(of: store.running) { _, running in
                if running, BranchFreshnessPolicy.shouldRefresh(didSubmit: true, now: Date(), lastFetch: nil) {
                    Task { await refreshBranch() }
                }
            }
            // BET-1214: a blocking card (permission / plan / question) can now be
            // scrolled away — it is a transcript-tail row, not a pinned overlay.
            // When a card ARRIVES while the user is following it is already in
            // view; the auto-scroll matters when they are scrolled away, so the
            // new ask is not silently missed. Fire ONCE on the no-card → card
            // transition, never per rebuild; re-arm when the card leaves.
            .onChange(of: isBlockingCardPresent) { _, nowPresent in
                let decision = ChatSessionStore.shouldScrollForCardArrival(nowPresent, wasPresent: wasBlockingCardPresent)
                // A focused message stays where it is: no jump to the bottom (F10).
                if decision.scroll, ChatCardFocusPolicy.allowsBottomJump(phase: store.focusPhase) {
                    scrollPosition.scrollTo(edge: .bottom, animated: true)
                }
                wasBlockingCardPresent = decision.present
            }
            // A snippet card that takes its content's height grows its row
            // after the list last scrolled.
            .onReceive(WidgetLiveStore.shared.heightChanges) { _ in
                keepBottomAfterCardResize()
            }
            // BET-673: fire one success haptic when a turn completes while the
            // user has scrolled up (scroll-to-bottom chip showing) and the scene
            // is active and haptics are enabled. The store coalesces multi-message
            // turns into ONE `turnCompletionCount` per turn (BET-752 task 5), so
            // `onChange` fires at most once per turn — no more per-message
            // double-fires from `turnComplete` flapping on `message.updated`.
            .onChange(of: store.turnCompletionCount) { _, _ in
                if shouldFireTurnCompleteHaptic(
                    turnCompleteEdge: true,
                    showScrollToBottom: showScrollToBottom,
                    isActive: scenePhase == .active,
                    hapticsEnabled: sessionStore.hapticsEnabled
                ) {
                    SessionHaptics.fire(.success, enabled: true)
                }
            }
            // The armed preamble is cleared box-side when the first message is
            // accepted, and no frame announces that: re-read when a turn starts
            // or settles while one is showing.
            .onChange(of: store.running) { _, _ in
                if handoffStore.armedPreamble != nil { handoffStore.refresh() }
            }
            .onChange(of: store.turnCompletionCount) { _, _ in
                if handoffStore.armedPreamble != nil { handoffStore.refresh() }
            }
            // The local copy of a loaded handoff draft has done its job once the
            // composer is empty again (sent, or cleared by the user).
            .onChange(of: composer.text) { _, text in
                if text.isEmpty { handoffStore.clearLocalDraft() }
            }
            .onChange(of: scenePhase) { _, phase in
                // Mirror foreground state to the box so it suppresses redundant
                // pushes for this session, and clear delivered notifications
                // when the user comes back to the screen. On background the
                // screen is still the top of the stack when the app returns,
                // so visibleSessionID stays set — only the box is told it's
                // not visible.
                switch phase {
                case .active:
                    // The 60 s usage / seat polls run only in the foreground (one immediate read on return).
                    usageStore.start()
                    accountsStore.setPollingActive(true)
                    Task { await refreshChatCards() }
                    MantaPushRouter.shared.visibleSessionID = store.sessionId
                    UsageAlertsStore.shared.activeSessionId = store.sessionId
                    Task { try? await api.reportFocus(sessionId: store.sessionId, visible: true) }
                    clearDeliveredNotifications(for: store.sessionId)
                case .background, .inactive:
                    usageStore.stop()
                    accountsStore.setPollingActive(false)
                    if UsageAlertsStore.shared.activeSessionId == store.sessionId { UsageAlertsStore.shared.activeSessionId = nil }
                    Task { try? await api.reportFocus(sessionId: nil, visible: false) }
                default:
                    break
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat-screen")
    }

    /// While the session loads there is nothing to act on, so the screen shows
    /// ONLY the transcript-shaped skeleton — no header, no composer, no cards.
    /// Hiding the chrome outright is both honest (a disabled control still
    /// invites a tap) and simpler than keeping every control in a disabled
    /// state. The skeleton (`ChatLoadingSkeleton`) occupies the same scroll
    /// region the real transcript will, so the first blocks replacing it cause
    /// no layout shift (BET-752 task 3, reconnecting the built skeleton).
    @ViewBuilder
    private var content: some View {
        if chatLoadingMode(isLoading: store.loading) == .skeleton {
            ChatLoadingSkeleton()
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(tokens.canvas.ignoresSafeArea())
                .accessibilityIdentifier("chat-loading-skeleton")
        } else {
            loadedLayout
        }
    }

    /// Drop the delivered notifications for a session the user just opened
    /// (or returned to) — the user is reading that session, so its
    /// notifications are consumed. The icon number is the box's count.
    private func clearDeliveredNotifications(for sessionId: String) {
        let center = UNUserNotificationCenter.current()
        center.getDeliveredNotifications { list in
            let ids = list
                .filter { ($0.request.content.userInfo["sessionId"] as? String) == sessionId }
                .map(\.request.identifier)
            if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
        }
        Task { await AppIconNumber.refresh() }
    }

    private var loadedLayout: some View {
        Group {
            if store.loadFailed {
                loadFailure
            } else {
                transcript
            }
        }
        .background(tokens.canvas.ignoresSafeArea())
        // The composer FLOATS as an overlay over the full-bleed transcript, so
        // messages genuinely pass under it while scrolling. The measured
        // `bottomBarHeight` of that floating stack feeds the transcript's
        // `additionalContentInset` bottom inset, so at rest the newest message
        // rests readable above the whole stack.
        //
        // Scrim FIRST so it draws beneath the composer stack. It is sized to
        // the composer's GLASS BOX only — reported by ComposerView via
        // `composerGlassHeight`, not the whole floating stack — so the
        // jump-to-bottom chip and the pinned cards above the box do not
        // extend it. `fadeInsideContainer: true` puts the fade band AT the
        // glass box's top edge instead of hanging above it, so the fade
        // begins right at the composer's own top edge and dissolves content
        // BEHIND the glass — everything above the box (transcript text,
        // chip, cards) stays fully readable.
        .overlay(alignment: .bottom) {
            Color.clear
                .frame(height: composerGlassHeight)
                .background(alignment: .bottom) {
                    Scrim(edge: .bottom, tokens: tokens, overhang: Self.scrimOverhang, fadeInsideContainer: true)
                }
                .allowsHitTesting(false)
        }
        .overlay(alignment: .bottom) {
            GlassEffectContainer(spacing: 0) {
                VStack(spacing: 0) {
                    bottomCards
                    if store.isBackgroundJobReadOnly {
                        // A background job takes no messages: the bar (the box's own
                        // wording) replaces the composer.
                        readOnlyJobBar
                    } else {
                    ComposerView(
                        sessionId: store.sessionId,
                        projectName: projectName,
                        api: api,
                        store: store,
                        modelStore: modelStore,
                        usageStore: usageStore,
                        seatUsageWindow: AccountsSelectors.dotWindow(accountsStore.conversationSeat),
                        onShowUsage: { showUsageSheet = true },
                        showScrollToBottom: showScrollToBottom,
                        onScrollToBottom: {
                            // Leaving a jump: back to the newest messages first.
                            store.clearFocus()
                            scrollPosition.scrollTo(edge: .bottom, animated: true)
                            showScrollToBottom = false
                        },
                        onGlassBoxHeightChange: { composerGlassHeight = $0 },
                        sessionDirectory: sessionWindow?.cwd,
                        onSlashClear: { Task { await clearSession() } },
                        onSlashFork: { Task { await forkSession() } },
                        onSlashHandoff: { goal in handoffStore.create(trigger: "user", goal: goal) },
                        historyTmuxSession: sessionWindow?.name,
                        historyWindowIndex: sessionWindow?.index,
                        text: $composer.text,
                        attachments: $composer.attachments,
                        inputFocused: $composerFocused
                    )
                    }
                }
                // Feeds the transcript's bottom content inset its height. Safe
                // to measure here: it is an overlay, so nothing it reports
                // changes the transcript.
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { height in
                    bottomBarHeight = height
                }
            }
        }
        .navigationDestination(for: PreviousSessionRoute.self) { route in
            PreviousSessionScreen(
                route: route,
                eventStore: eventStore,
                capabilities: capabilities,
                api: api,
                tokens: tokens,
                path: $path
            )
            .id(route.sessionId)
        }
        .navigationDestination(for: SubagentSession.self) { agent in
            ChatSubagentScreen(
                childSessionId: agent.childSessionId,
                title: agent.taskName,
                subtitle: agent.subtitle,
                eventStore: eventStore,
                capabilities: capabilities,
                api: api,
                tokens: tokens,
                path: $path
            )
            .id(agent.childSessionId)
        }
        // The identity moved into the system navigation bar (BET-821): the bar
        // supplies its own scroll-edge effect and reserves its own space, so the
        // transcript no longer needs a hand-rolled top scrim or a reserved
        // header height.
        // Offline must not read as "the model is quiet": a slim banner pinned
        // just below the navigation bar. It disappears on its own when
        // `degraded` flips false.
        .overlay(alignment: .top) {
            if store.degraded {
                Text("Connection lost — reconnecting…")
                    .font(.manta(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(tokens.danger)
                    .padding(.horizontal, Metrics.spacing.sp3)
                    .padding(.vertical, Metrics.spacing.sp1)
                    .background(tokens.danger.opacity(0.12), in: Capsule())
                    .padding(.top, Metrics.spacing.sp2)
                    .transition(.opacity)
                    .accessibilityIdentifier("connection-banner")
            }
        }
        .sheet(isPresented: $showOverflow, onDismiss: flushPendingPush) { overflowSheet }
        .sheet(item: $overflowDestination, onDismiss: flushPendingPush) { destination in
            destinationCard(destination)
        }
        .modifier(ReplyCardsHost(
            context: replyCards, eventStore: eventStore,
            tmuxSession: sessionWindow?.name, windowIndex: sessionWindow?.index,
            modelNames: modelNames, tokens: tokens,
            onArtifacts: { store.updateReplyArtifacts($0) }))
        // The Activity sheet for a tool run — tapped from a run row, or from the
        // working line while the run is still the tail of a running turn.
        .sheet(item: $deletePrompt) { prompt in
            SessionWorktreePromptSheet(prompt: prompt) { answer in
                deletePrompt = nil
                switch answer {
                case .cancel: return
                case .keep: Task { await runDelete(dirtyWorktree: "keep", shownPath: prompt.ask.path) }
                case .remove: Task { await runDelete(dirtyWorktree: "remove", shownPath: prompt.ask.path) }
                }
            }
        }
        .sheet(item: $activityTarget, onDismiss: flushPendingPush) { target in
            ActivitySheet(
                store: store,
                runID: target.runID,
                tokens: tokens,
                onOpenSubagent: { openSubagent($0) }
            )
        }
        // BET-824 — each meter opens the sheet for what it represents: the
        // strip opens context, the dot opens the plan.
        .sheet(isPresented: $showContextSheet) {
            contextSheet
        }
        .sheet(isPresented: $showUsageSheet) {
            usageSheet
        }
        // Reconnect on a pinned send-error line: Accounts, with that provider first.
        .sheet(item: $reconnectTarget) { target in
            NavigationStack {
                AccountsScreen(store: accountsStore, focusProvider: target.provider, ownsLifecycle: false)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { reconnectTarget = nil }
                        }
                    }
            }
        }
        .confirmActionSheet(
            isPresented: $confirmingEditLast,
            title: "Replace your draft with the pending message?",
            message: "Your current draft is replaced by the message you sent.",
            destructiveTitle: "Replace draft",
            destructiveAction: { Task { await performEditLast() } }
        )
        // Conversation search (WS06 M-06-1).
        .sheet(isPresented: $showSearch) {
            SearchScreen(primarySessionId: store.sessionId)
        }
        // Rename this session (WS04 M-04-4).
        .sheet(item: $renameTarget) { target in
            SessionRenameSheet(title: "Rename session", initialName: target.initialName) { newName in
                await sessionStore.renameSession(project: target.project, index: target.index, newName: newName)
            }
        }
    }

    // MARK: - Overflow sheet (§8)

    private var overflowSheet: some View {
        ChatOverflowSheet(
            sessionTitle: title,
            projectName: projectName,
            onSchedules: { overflowDestination = .schedules },
            onSecrets: { overflowDestination = .secrets },
            onArtifacts: { overflowDestination = .artifacts },
            onCompact: { store.compact() },
            onClear: { Task { await clearSession() } },
            onFork: { Task { await forkSession() } },
            onDelete: { Task { await deleteSession() } },
            canDelete: MantaOwnChat.offersDelete(clearRoute: sessionWindow?.clearRoute),
            settingsStore: settingsStore,
            onToggleTrust: { _ in flipTrustMode() },
            scheduleCount: scheduleCount,
            handoff: handoffStore,
            onOpenPrevious: { entry in
                pendingPush = .previous(PreviousSessionRoute(
                    sessionId: entry.sessionId,
                    title: handoffStore.openTitle(for: entry)
                ))
            },
            // A background job's own session is read-only: Compact / Clear / Fork /
            // Delete / Trust / Rename are hidden (WS02 M-02-2).
            isReadOnlyJob: store.isBackgroundJobReadOnly,
            onRename: { beginRename() },
            onWebhooks: { overflowDestination = .webhooks }
        )
        .task {
            await refreshScheduleCount()
            await jobsStore.refresh()
        }
        // Re-read the handoff links when the sheet opens, so "Previous sessions" is
        // current even if the read at chat open was missed.
        .onAppear { handoffStore.refresh() }
    }

    // MARK: - Auto-handoff

    /// Connect the handoff store to this screen: where its hints surface, and
    /// what a committed replacement / branch / loaded draft does here.
    private func wireHandoff() {
        handoffStore.onHint = { store.actionHint = $0 }
        let source = handoffStore.sessionId
        handoffStore.onSwitchToSuccessor = { store.move(to: $0, from: source) }
        handoffStore.onOpenBranch = { openHandoffBranch($0) }
        handoffStore.onDraft = { loadHandoffDraft($0) }
    }

    /// The conversation continued in a new session (§6.4): the screen, the composer and a recording stay; what
    /// describes the current session starts again.
    private func sessionMoved(from old: String, to new: String) {
        VoiceOutbox.shared.reassign(from: old, to: new)
        scope.move(to: new)
        wireHandoff()
        handoffStore.start()
        restoreHandoffDraft()
        modelStore.load()
        modelStore.loadAgentsIfNeeded()
        accountsStore.start()
        jobsStore.startAutoRefresh()
        Task { await jobsStore.refresh() }
        wireChatCards()
        if scenePhase == .active {
            MantaPushRouter.shared.visibleSessionID = new
            MantaPushRouter.shared.visibleThreadIDs = store.threadSessionIDs
            UsageAlertsStore.shared.activeSessionId = new
            Task { try? await api.reportFocus(sessionId: new, visible: true) }
            clearDeliveredNotifications(for: new)
        }
        Task { await resolveWindowAndBranch() }
    }

    /// A branch this device started: copy the model choice, then open it. (Only
    /// the initiating device gets here — the store gates on that.)
    private func openHandoffBranch(_ branchId: String) {
        modelStore.rebind(to: branchId)
        path.append(SessionOpenTarget(
            project: projectName,
            windowIndex: sessionWindow?.index ?? 0,
            name: "\(title) handoff",
            sessionId: branchId
        ))
    }

    /// A draft from "Edit first": already persisted locally by the store. An
    /// existing composer text is appended BELOW it, never overwritten (§8).
    private func loadHandoffDraft(_ draft: String) {
        composer.text = HandoffComposerCarry.appendBelow(draft, composer.text)
        composerFocused = true
        store.actionHint = "Handoff draft loaded — edit it, then send"
    }

    /// A draft that was loaded but never sent (the app was killed, or the chat
    /// was left): put it back, below anything already typed.
    private func restoreHandoffDraft() {
        guard let local = handoffStore.restoreLocalDraft(), !composer.text.contains(local) else { return }
        composer.text = HandoffComposerCarry.appendBelow(local, composer.text)
    }

    // MARK: - Trust mode (BET-748 gap #14)

    /// Flip the `chatAutoAllow` trust setting: flip to the opposite of its
    /// current value, persist over the store's `config:update` path, and only
    /// treat it as changed after the box confirms. A failed update never
    /// fabricates a success — the visible toggle stays put (it reads the store,
    /// which only mutates on success) and the composer `actionHint` bus says
    /// why. Shared by the overflow toggle.
    private func flipTrustMode() {
        guard let entry = SettingsSchema.entries.first(where: { $0.id == "chatAutoAllow" }) else { return }
        let target = settingsStore.current(entry) != .bool(true)
        Task { await setTrustMode(entry, target) }
    }

    private func setTrustMode(_ entry: SettingEntry, _ enabled: Bool) async {
        do {
            try await settingsStore.setBool(entry, enabled)
        } catch {
            await MainActor.run { store.actionHint = "Couldn't change trust mode — check the connection" }
        }
    }

    /// The BET-627 overflow items that present their cards here.
    @ViewBuilder
    private func destinationCard(_ destination: OverflowDestination) -> some View {
        switch destination {
        case .schedules:
            SchedulesCard(
                sessionId: store.sessionId,
                onClose: { overflowDestination = nil }
            )
        case .secrets:
            SecretsCard(
                sessionId: store.sessionId,
                onClose: { overflowDestination = nil }
            )
        case .artifacts:
            ArtifactsCard(
                sessionId: store.sessionId,
                onClose: { overflowDestination = nil },
                projectName: projectName,
                cwd: sessionWindow?.cwd,
                composer: composer,
                // The jump runs once the sheet is gone (`flushPendingPush`).
                onJumpToMessage: { messageID in
                    pendingArtifactJump = messageID
                    overflowDestination = nil
                }
            )
        case .webhooks:
            WebhooksCard(
                sessionId: store.sessionId,
                onClose: { overflowDestination = nil }
            )
        }
    }

    /// A task row tapped inside the Activity sheet: dismiss the sheet, then push
    /// the subagent as a full screen on this stack (a subagent's transcript is
    /// content navigation, which does not belong inside a sheet). The push runs
    /// from the sheet's `onDismiss:`.
    private func openSubagent(_ agent: SubagentSession) {
        pendingPush = .subagent(agent)
        activityTarget = nil
    }

    /// Run the push a just-dismissed sheet asked for. A sheet closed any other
    /// way (swipe, Done) leaves nothing pending, so this is a no-op then.
    private func flushPendingPush() {
        // A jump the Artifacts card asked for: through the C2 route, which this
        // screen itself consumes (F10).
        if let messageID = pendingArtifactJump {
            pendingArtifactJump = nil
            navigator.open(.message(sessionID: store.sessionId, messageID: messageID))
        }
        if let rename = pendingRename {
            pendingRename = nil
            renameTarget = rename
        }
        guard let push = pendingPush else { return }
        pendingPush = nil
        push.perform(on: $path)
    }

    /// (Re)load the scheduled-task count backing the sheet's live badge.
    private func refreshScheduleCount() async {
        if let jobs = try? await api.listSchedules(sessionId: store.sessionId) {
            scheduleCount = jobs.count
        }
    }

    /// Seed plan mode from opencode's own session agent (the desktop's
    /// BET-949 §5 behaviour). A session pre-set to plan OUTSIDE this device is
    /// only discoverable here — its stored `planOn` key can't know, so the chip
    /// would otherwise read off until some unrelated event happened to arrive.
    /// Non-fatal: on failure or absence the stored value is left alone and no
    /// error is surfaced. `setPlan` also re-reads the model for the mode being
    /// entered, so the composer shows that mode's remembered model.
    private func seedPlanModeFromBox() {
        Task {
            guard let agent = try? await api.sessionAgent(sessionId: store.sessionId) else { return }
            let planNow = agent == "plan"
            modelStore.setPlan(planNow)
        }
    }

    /// The chat screen knows its project by NAME only, but every session action
    /// (clear/fork/delete) and the branch lookup need the tmux window index and
    /// its working directory. Resolve both once when the screen appears. After
    /// `sessionWindow` is known, the branch stays current through `refreshBranch()`
    /// (the 5s poll `pollBranch` + a refresh on submit).
    private func resolveWindowAndBranch() async {
        guard let projects = try? await api.projects(),
              let project = projects.first(where: { $0.tmuxSession == projectName }),
              let window = project.windows.first(where: { $0.opencodeSessionId == store.sessionId })
        else { return }
        let cwd = window.paneCurrentPath.isEmpty ? project.defaultCwd : window.paneCurrentPath
        await MainActor.run {
            sessionWindow = (project.tmuxSession, window.index, cwd, window.worktreePath,
                             SessionClearRoute.of(project: project.tmuxSession, window: window))
            branchRelPath = Self.relativeWorkingPath(cwd: cwd, root: project.defaultCwd)
        }
        await refreshBranch()
    }

    /// Re-fetch the git branch for the session's working directory. The desktop
    /// polls every 5s AND refreshes on submit so a terminal-side `git checkout`
    /// reflects within one tick; the chat does the same (BET-747 gap #13).
    private func refreshBranch() async {
        guard let cwd = sessionWindow?.cwd, !cwd.isEmpty else { return }
        if let resolved = try? await api.vcsBranch(directory: cwd) {
            await MainActor.run {
                branch = resolved
                lastBranchFetch = Date()
            }
        }
    }

    /// The branch poll. Ticks at once (a no-op while the last fetch is fresh), then every
    /// `BranchFreshnessPolicy.pollInterval`. Cancelled when the screen disappears or the app leaves the
    /// foreground (the `.task` lifecycle hook owns it).
    private func pollBranch() async {
        while !Task.isCancelled {
            if BranchFreshnessPolicy.shouldRefresh(didSubmit: false, now: Date(), lastFetch: lastBranchFetch) {
                await refreshBranch()
            }
            try? await Task.sleep(nanoseconds: UInt64(BranchFreshnessPolicy.pollInterval * 1_000_000_000))
        }
    }

    /// The session's working directory relative to the project root, so the
    /// branch capsule shows *where* the branch lives (`project/⎇ branch`), not
    /// just the branch name. Falls back to the pane's own last path component
    /// when the cwd isn't under the project root.
    private static func relativeWorkingPath(cwd: String, root: String) -> String {
        let trimmedRoot = root.hasSuffix("/") ? String(root.dropLast()) : root
        if trimmedRoot.isEmpty || cwd == trimmedRoot { return "" }
        if let range = cwd.range(of: trimmedRoot), range.lowerBound == cwd.startIndex {
            var rel = String(cwd[range.upperBound...])
            rel = rel.hasPrefix("/") ? String(rel.dropFirst()) : rel
            return rel
        }
        return (cwd as NSString).lastPathComponent
    }

    /// Clear = a fresh opencode session in the SAME window. Stay on the screen
    /// and re-point it at the new id; the transcript comes back empty because
    /// the session really is new.
    private func clearSession() async {
        guard let w = sessionWindow else {
            store.actionHint = "Can't clear — session's window not found. Go back and reopen from the list."
            return
        }
        let newId: String?
        do {
            switch w.clearRoute {
            case .mantaChat:
                newId = try await api.clearMantaChat(fromSessionId: store.sessionId)
            case .window:
                newId = try await api.clearSession(
                    sessionName: w.name, windowIndex: w.index, cwd: w.cwd, title: title)
            }
        } catch {
            let hint = BoxCapabilities.isUnknownChannel(error)
                ? UpdateBoxNote.text : "Clear failed — the session is still there"
            await MainActor.run { store.actionHint = hint }
            return
        }
        guard let newId, !newId.isEmpty else {
            await MainActor.run { store.actionHint = "Clear failed — the session is still there" }
            return
        }
        // Carry the chosen model + effort to the new session id before the
        // wrapper rebuilds the stores against it (matching the desktop's clear,
        // which copies the override into the new session's key). The catalog
        // already holds the box-wide model list, so nothing reloads.
        modelStore.rebind(to: newId)
        let oldId = store.sessionId
        await MainActor.run { onCleared(oldId, newId) }
    }

    /// Fork this session into a fresh window and open the fork. `seed`, when
    /// present ("Quote in new session", BET-1353), is the composer draft the
    /// fork opens with — carried across the route via `SessionOpenTarget.seed`.
    private func forkSession(seed: String? = nil) async {
        guard let w = sessionWindow else {
            store.actionHint = "Can't fork — session's window not found. Go back and reopen from the list."
            return
        }
        let newSessionId: String?
        do {
            newSessionId = try await api.forkSession(
                sessionId: store.sessionId, sessionName: w.name,
                windowName: "\(title)-fork", cwd: w.cwd)
        } catch {
            await MainActor.run { store.actionHint = "Fork failed — nothing was created" }
            return
        }
        guard let newSessionId, !newSessionId.isEmpty else {
            await MainActor.run { store.actionHint = "Fork failed — nothing was created" }
            return
        }
        // Fork = a full copy of the session in a fresh window. Land on the
        // fork: push the new session as the next destination (sessionId is
        // present, so it opens the forked chat). The original stays one pop
        // back. windowIndex is not used when sessionId is set.
        await MainActor.run {
            path.append(SessionOpenTarget(project: projectName, windowIndex: w.index, name: "\(title) fork", sessionId: newSessionId, seed: seed))
        }
    }

    /// The single quote path (BET-1353): "Quote" prepends the built blockquote
    /// to THIS session's composer; "Quote in new session" seeds a fork's
    /// composer and opens it. Both run through `QuoteText.buildQuoteBlock`, so
    /// whatever lands in the composer is exactly the sent form.
    private func quote(_ selection: String, into destination: QuoteDestination) async {
        switch destination {
        case .thisSession:
            // The controller turns the raw selection into the blockquote itself
            // (never pass an already-built block) and focuses the composer.
            await MainActor.run {
                if !composer.insert(text: selection, mode: .quote) {
                    store.actionHint = composer.acceptsInput ? "Nothing to quote" : "This chat is read-only"
                }
            }
        case .newSession:
            guard let block = QuoteText.buildQuoteBlock(selection) else {
                await MainActor.run { store.actionHint = "Nothing to quote" }
                return
            }
            await forkSession(seed: block)
        }
    }

    /// Delete this session: the SAME close flow as the list (worktree clean-on-close, the dirty-tree question, the kill),
    /// plus deleting the conversation — on the box, bound to THIS window's identity.
    private func deleteSession() async {
        await runDelete(dirtyWorktree: nil, shownPath: nil)
    }

    private func runDelete(dirtyWorktree: String?, shownPath: String?) async {
        guard capabilities.has(.sessionsClose) != false else {
            store.actionHint = UpdateBoxNote.text
            return
        }
        guard let w = sessionWindow else {
            store.actionHint = "Can't delete — session's window not found."
            return
        }
        let expect = SessionCloseExpect(opencodeSessionId: store.sessionId, worktreePath: shownPath ?? w.worktree)
        do {
            let result = try await api.sessionsClose(
                project: projectName, windowIndex: w.index, dirtyWorktree: dirtyWorktree, deleteConversation: true, expect: expect
            )
            if let ask = result.needsConfirm {
                await MainActor.run {
                    deletePrompt = SessionWorktreePrompt(
                        key: "chat-delete", project: projectName, index: w.index, windowName: title,
                        worktreePath: ask.path, ask: ask, expect: expect
                    )
                }
                return
            }
            guard result.ok else {
                await MainActor.run { store.actionHint = result.error ?? "Delete failed — the session is still there" }
                return
            }
            await MainActor.run {
                if !result.warnings.isEmpty { store.actionHint = result.warnings.joined(separator: " ") }
                dismiss()
            }
        } catch {
            await MainActor.run {
                store.actionHint = BoxCapabilities.isUnknownChannel(error)
                    ? UpdateBoxNote.text : "Delete failed — the session is still there"
            }
        }
    }

    private var transcript: some View {
        // The whole scroll layer lives in `TranscriptListView`, which renders a
        // snapshot of `store.rows` via `TiledView(items:)`. There is no separate
        // data source or change log to fall out of sync with the scroll view —
        // the BET-807/BET-1062 lifetime hazard is gone with the snapshot API.
        TranscriptListView(
            store: store,
            tokens: tokens,
            bottomInset: bottomBarHeight,
            scrollPosition: $scrollPosition,
            onPointsFromBottom: { showScrollToBottom = $0 > Self.scrollToBottomThreshold },
            onOpenActivity: { activityTarget = ActivityTarget(runID: $0) },
            header: { sessionHeaderBlock }
        )
        // Deliver the blocking-card actions to the transcript cells via the
        // SwiftUI environment (BET-1214). The subagent drill-in keeps `nil`.
        .environment(\.transcriptCardActions, store.mutationPolicy == .readOnlyJob ? readOnlyCardActions : cardActions)
        // The jumped-to message's highlight (WS02 F10, drawn by the cell: M-02-1).
        .environment(\.transcriptHighlightedRowID, store.focusedRowID)
        // Deliver the box-wide widget live store to widget cards so liveness
        // can ride on the store rather than the cell (BET-1326).
        .environment(\.widgetLiveStore, WidgetLiveStore.shared)
        // Delivers the handoff store to `handoff` tool-part cards (same route as
        // the widget store); read-only surfaces leave it unset.
        .environment(\.handoffStore, handoffStore)
    }
    /// How far above the bottom the user must scroll for the down-arrow to
    /// appear. Same magnitude MessagingUI uses internally for its own "near
    /// bottom" checks.
    private static let scrollToBottomThreshold: CGFloat = 100

    // MARK: - Loading skeleton (D2 / BET-631)

    // The loading skeleton (`ChatLoadingSkeleton`) is the chat screen's
    // loading state — `content` renders it while `store.loading` (BET-752 task
    // 3). It is ALSO the harness scene `ChatLoadingScene` (MantaAppRoot) that
    // the capture fixture drives, so fixture and live screen share one view.

    // MARK: - Context meter (BET-824)

    /// The context breakdown exactly as the box sent it — measured on the box
    /// against the SELECTED model (WS11 D2), so the pill's percentage and the
    /// sheet's "of N" describe one model. No client recompute.
    private var contextBreakdown: StreamContextPayload? { store.context }

    /// The context percentage from the SELECTED model's breakdown: a real
    /// percentage when the box reports one, nil when it has none (nil early in
    /// a session, and again after a compaction). A missing value renders
    /// nothing — never a confident 0%.
    private var contextPct: Double? {
        guard let pct = contextBreakdown?.pct, pct.isFinite else { return nil }
        return pct
    }

    /// Whether the prompt cache has gone cold. One read, so the tint, the label
    /// and the accessibility string cannot disagree.
    private var cacheIsStale: Bool {
        _ = staleTick   // re-read when the one-shot timer at `staleAt` fires
        return UsageMeters.isCold(store.cache, now: Date())
    }

    /// Bumped by the timer at the box's `staleAt` so the cold state flips with no
    /// new frame (WS11 D2). The decision itself stays on the box.
    @State private var staleTick = 0

    private func flipAtStaleAt() async {
        guard let staleAt = store.cache?.staleAt else { return }
        let waitMs = staleAt - Date().timeIntervalSince1970 * 1000
        if waitMs > 0 {
            try? await Task.sleep(nanoseconds: UInt64(waitMs * 1_000_000) + 50_000_000)
        }
        guard !Task.isCancelled else { return }
        staleTick += 1
    }

    private var modelNames: [String: String] {
        Dictionary(modelStore.models.map { ("\($0.providerID)/\($0.id)", $0.name) }, uniquingKeysWith: { first, _ in first })
    }

    private var activeModelName: String {
        ChatModel.label(modelStore.models,
                        override: modelStore.override,
                        configuration: modelStore.configDefault,
                        provider: modelStore.defaultModel)
    }

    /// The band colour for the current context reading (strip + sheet).
    private var contextBandColor: Color {
        if cacheIsStale { return tokens.warn }
        if let pct = contextPct {
            return MeterRing.tint(UsageMeters.band(pct), tokens)
        }
        return tokens.tx4
    }

    /// The header block mounted via `.safeAreaBar(edge: .top)` below the system
    /// navigation bar: a branch row (when a branch exists) stacked over a
    /// full-width context row. Its own background is fully opaque `tokens.canvas`
    /// so the bar's default material is not visible — that removes the seam
    /// between the solid nav bar and the block. The branch row drops out
    /// entirely when there is no branch (`GitSessionHeaderRow` renders nothing then).
    @ViewBuilder
    private var sessionHeaderBlock: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
            // "Continued from … · View previous" at the top of a successor.
            if let notice = handoffStore.notice {
                HandoffNoticeRow(notice: notice, tokens: tokens) {
                    path.append(PreviousSessionRoute(
                        sessionId: notice.previousSessionId,
                        title: handoffStore.title(for: notice.previousSessionId)
                    ))
                }
            }
            // The branch chip, the checks chip and the "Connect GitHub" offer (WS05
            // M-05-1). Plain label when GitHub isn't in play; nothing without a branch.
            GitSessionHeaderRow(
                branch: branch,
                relPath: branchRelPath,
                cwd: sessionWindow?.cwd,
                sessionId: store.sessionId,
                shipModel: modelStore.override,
                readOnly: store.isBackgroundJobReadOnly,
                tokens: tokens,
                composer: composer
            )
            contextStrip
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.bottom, Metrics.spacing.sp2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tokens.canvas)
        .overlay(alignment: .bottom) {
            Rectangle().fill(tokens.borderSubtle).frame(height: 1)
        }
    }

    /// Full-width, one-tap strip directly under the navigation bar: the word
    /// "Context", a linear meter filling the remaining width, the percentage,
    /// a chevron. Always rendered for a KNOWN reading, because a meter that
    /// hides itself is a meter the user cannot find — the desktop's session
    /// header pill is always visible, and iOS matches it. It animates in above
    /// the transcript via `safeAreaBar`, and renders nothing while the reading
    /// is unknown (never a fabricated 0%). A `Gauge`, not a `ProgressView` —
    /// the HIG treats progress indicators as transient, and this one never
    /// disappears once the reading is known, so it reads as a persistent meter
    /// and VoiceOver announces it so.
    ///
    /// For a model that reports NO max context (`hasLimit == false`) the strip
    /// renders a solid full-green fill with no percentage — an "active, but
    /// unbounded" reading instead of a fabricated number.
    @ViewBuilder
    private var contextStrip: some View {
        if let ctx = contextBreakdown, !ctx.hasLimit {
            unknownContextStrip
        } else if let pct = contextPct, UsageMeters.shouldShowContext(pct: pct) {
            knownContextStrip(pct)
        }
    }

    private func knownContextStrip(_ pct: Double) -> some View {
        Button { showContextSheet = true } label: {
            HStack(spacing: Metrics.spacing.sp2) {
                Text("Context")
                    .font(.manta(size: Metrics.type.twoXS, weight: .semibold))
                    .foregroundColor(tokens.tx4)
                Gauge(value: pct, in: 0...100) { EmptyView() }
                    .gaugeStyle(.accessoryLinearCapacity)
                    .tint(contextBandColor)
                    .frame(maxWidth: .infinity, maxHeight: 4)
                Text("\(Int(pct.rounded()))%")
                    .font(.manta(size: Metrics.type.twoXS, weight: .bold))
                    .foregroundColor(contextBandColor)
                if let coldLabel = UsageMeters.staleChipLabel(store.cache, now: Date()) {
                    Text(coldLabel)
                        .font(.manta(size: Metrics.type.twoXS, weight: .bold))
                        .foregroundColor(tokens.warn)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: Metrics.type.twoXS, weight: .semibold))
                    .foregroundColor(tokens.tx4)
            }
            .frame(height: 24)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            cacheIsStale
                ? "Context \(Int(pct.rounded())) percent, cache cold, \(UsageMeters.formatTokens(store.cache?.staleTokens)) tokens re-billed on the next message"
                : "Context \(Int(pct.rounded())) percent"
        )
        .accessibilityIdentifier("context-strip")
        // Context legitimately drops after a compaction; animate that drop
        // rather than snapping it, or it reads as a glitch.
        .animation(.easeInOut(duration: 0.4), value: pct)
    }

    private var unknownContextStrip: some View {
        Button { showContextSheet = true } label: {
            HStack(spacing: Metrics.spacing.sp2) {
                Text("Context")
                    .font(.manta(size: Metrics.type.twoXS, weight: .semibold))
                    .foregroundColor(tokens.tx4)
                Gauge(value: 100, in: 0...100) { EmptyView() }
                    .gaugeStyle(.accessoryLinearCapacity)
                    .tint(tokens.ok)
                    .frame(maxWidth: .infinity, maxHeight: 4)
                Image(systemName: "chevron.right")
                    .font(.system(size: Metrics.type.twoXS, weight: .semibold))
                    .foregroundColor(tokens.tx4)
            }
            .frame(height: 24)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Context — no max context info for this model")
        .accessibilityIdentifier("context-strip")
    }

    @ViewBuilder
    private var contextSheet: some View {
        // The strip only shows for a known reading (or the no-max-context
        // unknown state), but the context can go unknown in the window between
        // the tap and the sheet presenting — never fabricate a 0% sheet for
        // "we don't know".
        if let ctx = contextBreakdown, !ctx.hasLimit || UsageMeters.shouldShowContext(pct: ctx.pct) {
            ContextSheet(
                context: ctx,
                cache: store.cache,
                isCold: cacheIsStale,
                limit: ctx.limit,
                // The model the BOX measured against (decision 4), not the client's own selection.
                modelName: ChatModel.contextModelLabel(modelStore.models, measured: ctx.model, basis: ctx.basis, fallback: activeModelName),
                bandColor: contextBandColor,
                tokens: tokens,
                onCompact: { store.compact() },
                onClear: { Task { await clearSession() } },
                onHandOff: { handoffStore.create(trigger: "button") },
                seat: ChatCardSeatLine.value(accountsStore.conversationSeat),
                allowsActions: !store.isBackgroundJobReadOnly
            )
        } else {
            Color.clear
        }
    }

    private var usageSheet: some View {
        UsageSheet(snapshots: usageStore.snapshots, lastFetch: usageStore.lastFetch, tokens: tokens, accounts: accountsStore)
    }

    /// Whether the one-per-session weekly warning banner should render.
    private var weeklyBannerVisible: Bool {
        UsageMeters.shouldShowWeeklyBanner(
            UsageMeters.weeklyWindow(usageStore.snapshots),
            alreadyShown: weeklyBannerShown
        )
    }

    /// The pinned dismissible card shown once per session when the weekly sits
    /// at/over 90%. "Details" opens the usage sheet; the × dismisses (and
    /// stays dismissed this session).
    private var weeklyBanner: some View {
        let weekly = UsageMeters.weeklyWindow(usageStore.snapshots)
        return HStack(spacing: Metrics.spacing.sp2) {
            MeterRing(pct: weekly?.pct ?? 0, color: tokens.danger, diameter: 14, lineWidth: 2.5, track: tokens.borderSubtle)
            VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
                Text("Weekly limit \(Int((weekly?.pct ?? 0).rounded()))%")
                    .font(.manta(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(tokens.danger)
                if let resetsAt = weekly?.resetsAt {
                    Text("Resets \(UsageMeters.formatReset(Date(timeIntervalSince1970: resetsAt / 1000), now: Date()))")
                        .font(.manta(size: Metrics.type.twoXS))
                        .foregroundColor(tokens.tx4)
                }
            }
            Spacer(minLength: 0)
            Button { showUsageSheet = true } label: {
                Text("Details")
                    .font(.manta(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(tokens.accentTx)
                    .padding(.horizontal, Metrics.spacing.sp2)
                    .padding(.vertical, Metrics.spacing.sp1)
                    .background(tokens.accentSoft, in: Capsule())
            }
            .buttonStyle(.plain)
            Button { weeklyBannerShown = true } label: {
                Image(systemName: "xmark")
                    .font(.system(size: Metrics.type.xs, weight: .semibold))
                    .foregroundColor(tokens.tx4)
                    .frame(width: Metrics.type.chatHeaderBtn, height: Metrics.type.chatHeaderBtn)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.leading, Metrics.spacing.sp3)
        .padding(.trailing, Metrics.spacing.sp2)
        .padding(.vertical, Metrics.spacing.sp2)
        .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radius.md)
                .stroke(tokens.borderSubtle, lineWidth: Metrics.spacing.spPx)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("weekly-banner")
    }

    // MARK: - Live cards (todos / permission / question)

    @ViewBuilder
    private var bottomCards: some View {
        VStack(spacing: Metrics.spacing.sp3) {
            // "Showing an earlier message · Jump to latest" / "Finding message…" (F10).
            if store.focusPhase != .none, !isFocusFailed {
                ChatCardFocusChip(phase: store.focusPhase, tokens: tokens, onJumpToLatest: { jumpToLatest() })
            }
            // A background job waiting for the user's go-ahead (F5) — first, because
            // the model is blocked on it. Never on a read-only job's screen.
            if !store.isBackgroundJobReadOnly, let approval = approvalStore.pending {
                ChatCardApprovalCard(
                    approval: approval,
                    busy: approvalStore.busy,
                    error: approvalStore.error,
                    tokens: tokens,
                    onApprove: { tools in Task { await approvalStore.approve(tools: tools) } },
                    onDecline: { Task { await approvalStore.decline() } }
                )
            }
            // The model stopped and needs a human decision (F3).
            if let blocked = store.blockedProgress {
                ChatCardBlocked(progress: blocked, tokens: tokens)
            }
            // The box could not say whether this is a background job: sends wait (F6).
            if store.mutationPolicy == .resolving, jobOwnership.lastFailure != nil {
                ChatCardResolvingLine(
                    retrying: jobOwnership.resolveInFlight,
                    tokens: tokens,
                    onRetry: { Task { await jobOwnership.resolve() } }
                )
            }
            // Handoff cards for this chat (preparing / ready / starting / failed)
            // and the armed successor's carried-over context. Only drawn when
            // there is something to show, so an empty stack adds no spacing.
            if !handoffStore.pinned.isEmpty || handoffStore.carriedContext != nil {
                HandoffPinnedCards(store: handoffStore, tokens: tokens)
            }
            if !store.isBackgroundJobReadOnly {
                // Weekly-limit banner (BET-824): one pinned dismissible card, once
                // per session, when the weekly window is at/over 90%. The dot
                // tracks the 5-hour window, so it can read green while the weekly
                // is nearly spent — this banner is the only thing between a green
                // dot and a multi-day lockout the user did not see coming.
                if weeklyBannerVisible {
                    weeklyBanner
                }
                // A credential failure: ONE actionable line, pinned (the transcript
                // does not repeat it). Reconnect opens Accounts on that provider.
                if let error = store.sessionError, let reconnect = error.display?.reconnect {
                    ChatCardSendErrorLine(
                        text: error.shownText,
                        tokens: tokens,
                        onReconnect: {
                            reconnectTarget = ChatCardReconnectTarget(provider: reconnect.accountsId)
                            store.dismissSessionError()
                        },
                        onDismiss: { store.dismissSessionError() }
                    )
                }
            }
            // The provider is being retried (rate limit, overload).
            if let retry = store.retry {
                ChatCardRetry(retry: retry, tokens: tokens)
            }
            if let compaction = store.compaction {
                ChatCardCompaction(state: compaction, tokens: tokens)
            }
            if let notice = store.compactionNotice {
                ChatCardCompactionNoticeView(notice: notice, tokens: tokens)
            }
            // Messages sent during a turn that the box is still holding: "Now"
            // (read at the agent's next step) and "After this turn". Pinned here,
            // not in the transcript, so they stay in view and actionable however
            // far the conversation is scrolled.
            if !store.inboxItems.isEmpty, !store.isBackgroundJobReadOnly {
                let gate = ChatCardInboxGate.resolve(available: store.chatCardsAvailable, canMutate: store.canMutate)
                PendingMessagesCard(
                    items: store.inboxItems,
                    running: store.running,
                    busyIDs: store.inboxBusyIDs,
                    tokens: tokens,
                    onSendNow: { store.setInboxDelivery(id: $0, to: .steer) },
                    onWait: { store.setInboxDelivery(id: $0, to: .queue) },
                    onCancel: { store.cancelInboxItem(id: $0) },
                    onEditLast: { editLastPendingMessage() },
                    actionsEnabled: gate.actionsEnabled,
                    gateNote: gate.gateNote
                )
            }
            // Only things that BLOCK the turn and need a tap stay here (plus the
            // pending-messages card above). Live
            // running tools render INSIDE the transcript (in the run they belong
            // to); sessionError / truncation / queued prompts AND the blocking
            // cards (permission / plan / question) all moved into the transcript
            // tail too (BET-1214), and so did the todo checklist — it is now the
            // transcript's last row, so it scrolls away instead of floating over
            // the conversation (spec §6).
        }
        .padding(.horizontal, Metrics.spacing.sp3)
        .padding(.top, Metrics.spacing.sp2)
    }

    // MARK: - Chat cards (WS02)

    private var isFocusFailed: Bool {
        if case .failed = store.focusPhase { return true }
        return false
    }

    /// The bar that replaces the composer for a background job's session.
    @ViewBuilder
    private var readOnlyJobBar: some View {
        if let job = jobOwnership.job {
            ChatCardReadOnlyJobBar(
                job: job,
                stopping: jobOwnership.stopping,
                tokens: tokens,
                onGoToParent: {
                    // The box returns the parent's project + window index; the key
                    // format is a client navigation concern (WS04).
                    if let parent = job.parent {
                        navigator.open(.session(windowKey: MantaNavigator.windowKey(
                            project: parent.project, windowIndex: parent.windowIndex)))
                    }
                },
                onStop: { Task { await jobOwnership.stop() } }
            )
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
        }
    }

    /// A background job's session has no live blocking cards: opening a run's detail
    /// sheet and expanding the checklist only READ. While the session is merely still
    /// being checked (`.resolving`) the live actions stay wired — the store's gate
    /// answers a tap with "One moment — checking this session" instead of a dead button.
    private var readOnlyCardActions: TranscriptCardActions {
        TranscriptCardActions.readOnly(
            onOpenActivity: { activityTarget = ActivityTarget(runID: $0) },
            onToggleTodos: { store.toggleTodos() }
        )
    }

    /// Whether the approval poll should run: a turn is running, the chat is in
    /// front, and the session is an ordinary one.
    private var approvalPollActive: Bool {
        store.running && store.canMutate && scenePhase == .active
    }

    /// Hook the chat-card stores into this screen.
    private func wireChatCards() {
        approvalStore.onHint = { store.actionHint = $0 }
        jobOwnership.onHint = { store.actionHint = $0 }
        jobOwnership.onPolicy = { policy in
            // The policy lands in the store and the composer in ONE main-actor step.
            store.applyMutationPolicy(policy)
            composer.acceptsInput = store.composerAcceptsInput
        }
        composer.acceptsInput = store.composerAcceptsInput
        approvalStore.setPolling(approvalPollActive)
        Task { await refreshChatCards() }
    }

    /// Re-ask the box what this session is and what is waiting on the user.
    private func refreshChatCards() async {
        await jobOwnership.resolve()
        await approvalStore.refresh()
    }

    /// Edit last (F8): cancel the newest pending message and put its text back in
    /// the composer. A non-empty draft is never overwritten without asking.
    private func editLastPendingMessage() {
        if composer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Task { await performEditLast() }
        } else {
            confirmingEditLast = true
        }
    }

    private func performEditLast() async {
        guard let restored = await store.editLastInboxItem() else { return }
        if !composer.insert(text: restored, mode: .replace) {
            // C3: a rejected insert is never ignored.
            UIPasteboard.general.string = restored
            store.actionHint = "Removed from the queue — it couldn't go back in the composer, so it's on your clipboard"
        }
    }

    // MARK: - Jump to a message (F10)

    private func threadChanged() {
        if MantaPushRouter.shared.visibleSessionID == store.sessionId {
            MantaPushRouter.shared.visibleThreadIDs = store.threadSessionIDs
        }
        consumeMessageRoute()
    }

    /// Consume a `.message` route aimed at THIS chat: focus the message. Other
    /// sessions' routes are left for their own screens.
    private func consumeMessageRoute() {
        guard case .message(let sessionID, let messageID, let partID)? = navigator.pending,
              store.threadSessionIDs.contains(sessionID) else { return }
        navigator.pending = nil
        // A link naming a session points at a message of that session unless it says otherwise.
        store.focus(messageID: messageID, in: partID ?? sessionID)
    }

    /// While a message is focused the transcript must not chase the tail; on
    /// presenting, the slice starts at the target, so the top edge IS the target.
    private func handleFocusPhase(_ phase: ChatCardFocusPhase) {
        switch phase {
        case .locating:
            scrollPosition.autoScrollsToBottomOnAppend = false
            scrollPosition.scrollsToBottomOnReplace = false
        case .presented:
            scrollPosition.autoScrollsToBottomOnAppend = false
            scrollPosition.scrollsToBottomOnReplace = false
            // Next run loop: the slice has to be in the list before it can scroll.
            Task {
                await Task.yield()
                scrollPosition.scrollTo(edge: .top, animated: true)
            }
        case .none, .failed:
            scrollPosition.autoScrollsToBottomOnAppend = true
            scrollPosition.scrollsToBottomOnReplace = true
        }
    }

    /// Called before the row is resized, so `showScrollToBottom` still says
    /// where the reader was.
    private func keepBottomAfterCardResize() {
        guard ChatCardFocusPolicy.keepsBottomOnResize(
            scrolledUp: showScrollToBottom, phase: store.focusPhase) else { return }
        Task {
            // The row takes its new height on a later layout pass, which the
            // list does not announce; the scroll has to come after it. The
            // sleep is never cancelled, so it cannot throw early.
            try? await Task.sleep(for: .milliseconds(100))
            // A message may have been focused in the meantime.
            guard ChatCardFocusPolicy.allowsBottomJump(phase: store.focusPhase) else { return }
            scrollPosition.scrollTo(edge: .bottom, animated: false)
        }
    }

    /// "Jump to latest" on the focus chip.
    private func jumpToLatest() {
        store.clearFocus()
        scrollPosition.autoScrollsToBottomOnAppend = true
        scrollPosition.scrollsToBottomOnReplace = true
        scrollPosition.scrollTo(edge: .bottom, animated: true)
    }

    /// Open the rename sheet for this session's window. The overflow sheet is still
    /// dismissing when this runs, so the sheet is presented from its `onDismiss`.
    private func beginRename() {
        guard let location = sessionStore.window(forSessionID: store.sessionId) else {
            store.actionHint = "Can't rename — session's window not found."
            return
        }
        pendingRename = ChatRenameTarget(project: location.project, index: location.window.index, initialName: location.window.name)
        showOverflow = false
    }

    /// The callbacks + context the blocking cards need now that they render in
    /// the transcript tail via `transcriptBlockView`, not the pinned bottom
    /// stack. Same closures the cards always took — only their delivery route
    /// changed (BET-1214).
    private var cardActions: TranscriptCardActions {
        TranscriptCardActions(
            buildModelName: buildModelName,
            onPermissionReply: { permission, reply in
                store.replyPermission(permission, reply: reply)
            },
            onQuestionSubmit: { question, answers in
                store.replyQuestion(question, answers: answers)
            },
            onQuestionReject: { question in
                store.rejectQuestion(question)
            },
            onBuildHere: { question, feedback in
                handleBuildHere(question, feedback: feedback)
            },
            onKeepPlanning: { question, feedback in
                store.keepPlanning(question: question, feedback: feedback)
            },
            onOpenPage: { question in openPlanPage(question.plan?.pageUrl) },
            onQuote: { selection, destination in
                Task { await quote(selection, into: destination) }
            },
            onOpenActivity: { activityTarget = ActivityTarget(runID: $0) },
            onToggleTodos: { store.toggleTodos() }
        )
    }

    /// True while a blocking card is present, driving the one-time scroll to
    /// its arrival (BET-1214).
    private var isBlockingCardPresent: Bool {
        store.hasBlockingCard
    }

    /// The session's BUILD-model name for the card's "Ready to build · …"
    /// subtitle — the remembered build model, independent of the current
    /// plan/build mode, falling back to the server default (the plan model is
    /// only ever the composer's active model while plan mode is on).
    private var buildModelName: String {
        let buildID = ChatModelPrefs.shared.selection(for: store.sessionId).map {
            OpencodeModelID(providerID: $0.providerID, modelID: $0.modelID)
        }
        return ChatModel.label(modelStore.models,
                               override: buildID,
                               configuration: modelStore.configDefault,
                               provider: modelStore.defaultModel)
    }

    private func handleBuildHere(_ question: QuestionRequest, feedback: String) {
        // Port of the desktop's buildHere: answer "Yes" (switches to the build
        // agent), flip local plan state off so the BUILD model becomes active,
        // then re-send the plan text ourselves (feedback appended) with that
        // build model — opencode's own "yes" would otherwise stamp the injected
        // build turn with the planning model.
        var prompt = question.plan?.text ?? ""
        let trimmed = feedback.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            prompt = prompt.isEmpty ? trimmed : "\(prompt)\n\n\(trimmed)"
        }
        modelStore.setPlan(false)
        let buildModel = modelStore.promptModel
        store.buildHere(question: question, planText: prompt, buildModel: buildModel)
    }

    private func openPlanPage(_ pageUrl: String?) {
        if let pageUrl, let url = URL(string: pageUrl) {
            UIApplication.shared.open(url)
        }
    }

    // MARK: - Load failure

    private var loadFailure: some View {
        VStack(spacing: Metrics.spacing.sp2) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: Metrics.type.display))
                .foregroundColor(tokens.warn)
            Text("Couldn't reach your server")
                .font(.manta(size: Metrics.type.body, weight: .semibold))
                .foregroundColor(tokens.tx1)
            Text("Tap to retry.")
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
        .onTapGesture { store.load() }
    }
}

// MARK: - Child drill-in (S4 / BET-576)

/// The pushed subagent screen. Unlike the S4b frozen fixture screen, this one
/// binds to a LIVE ChatSessionStore for the child opencode session — the
/// transcript streams while the child is open. Built on the SAME TiledView +
/// `TranscriptRow` machinery as the parent chat (BET-670): the child store
/// produces rows exactly like the parent, so the wiring is identical — same
/// scroll-position config, same `.headerContent` spacer pattern (for its own
/// header), same cell, prepend loader and running indicator. No composer, no
/// cards, no scrim — the child is read-only.
struct ChatSubagentScreen: View {
    let title: String
    let subtitle: String
    let childSessionId: String?
    /// The child screen OWNS its store (BET-1024). Keyed by the child session
    /// id and constructed from the shared eventStore + api, it is tied to this
    /// screen's identity via `.id(childSessionId)` at the call site — so a
    /// parent-side push/dismiss or any store sweep can never rebind this
    /// screen to a different, empty store. The parent owns nothing about it.
    @StateObject private var store: ChatSessionStore
    let tokens: Tokens
    /// The enclosing navigation stack's path, so a nested subagent opened from
    /// this screen's Activity sheet can be pushed next to this one.
    @Binding var path: NavigationPath
    /// The run this screen's Activity sheet is showing, if open.
    @State private var activityTarget: ActivityTarget?
    /// The navigation depth this screen appeared at (popped = the path is shallower than this).
    @State private var appearDepth = 0
    /// A nested subagent to push once the Activity sheet has finished
    /// dismissing (flushed from the sheet's `onDismiss:`).
    @State private var pendingPush: PendingPush?

    init(childSessionId: String?, title: String, subtitle: String, eventStore: MantaEventStore, capabilities: BoxCapabilitiesStore, api: MantaAPIClient, tokens: Tokens, path: Binding<NavigationPath>) {
        self.childSessionId = childSessionId
        self.title = title
        self.subtitle = subtitle
        self.tokens = tokens
        self._path = path
        _store = StateObject(wrappedValue: ChatSessionStore(
            sessionId: childSessionId ?? "",
            eventStore: eventStore,
            api: api,
            isReadOnly: true,
            capabilities: capabilities
        ))
    }

    /// Drives MessagingUI's `TiledView` scroll layer for the child transcript:
    /// stays on the newest message as the child streams, and stops following
    /// the moment the user scrolls away. Same config as the parent chat.
    @State private var scrollPosition = TiledScrollPosition(
        autoScrollsToBottomOnAppend: true,
        scrollsToBottomOnReplace: true
    )
    /// Rendered by `TranscriptListView` from a snapshot of `store.rows` — no
    /// separate data source or change log (BET-1105).

    var body: some View {
        content
            .navigationTitle(subtitle.isEmpty ? title : "\(title) · \(subtitle)")
            .navigationBarTitleDisplayMode(.inline)
            .mantaNavigationBarBackground(tokens)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("subagent-scene")
    }

    /// Unset when a task part has not yet been stamped with a child session id
    /// (see `SubagentSession`): there is nothing to stream yet, so explain it
    /// instead of pushing a silent blank screen.
    private var hasSession: Bool { !(childSessionId?.isEmpty ?? true) }

    @ViewBuilder private var content: some View {
        if hasSession {
            transcript
        } else {
            emptyState
        }
    }

    private var transcript: some View {
        TranscriptListView(
            store: store,
            tokens: tokens,
            bottomInset: 0,
            scrollPosition: $scrollPosition,
            onPointsFromBottom: nil,
            onOpenActivity: { activityTarget = ActivityTarget(runID: $0) },
            // BET-1257 — a literally-empty `EmptyView()` header broke touch
            // delivery to the transcript on THIS screen specifically: the
            // child is reached via `NavigationStack.navigationDestination`
            // (a push), while the parent's identical `TranscriptListView` is
            // the stack's root. Measured with real HID input (idb, clean
            // single-process room): with `EmptyView()` the collection view's
            // pan gesture recognizer never even reaches `.began` — zero pan
            // events under five real swipes, confirmed on a screenshot that
            // the transcript never moved. Swapping in ANY non-empty
            // `.safeAreaBar` content (a 0.5pt clear spacer — no visual
            // change) restored a full pan trace (Began/Changed/Ended,
            // hundreds of points of real movement) with no other change.
            // The parent, which has always passed real header content here,
            // is the control and is untouched by this file.
            header: { Color.clear.frame(height: 0.5) }
        )
        .background(tokens.canvas.ignoresSafeArea())
        // A read-only surface: the blocking cards stay inert, but opening a run's
        // Activity sheet and expanding the checklist only READ, so those work.
        .environment(\.transcriptCardActions, TranscriptCardActions.readOnly(
            onOpenActivity: { activityTarget = ActivityTarget(runID: $0) },
            onToggleTodos: { store.toggleTodos() }
        ))
        .sheet(item: $activityTarget, onDismiss: flushPendingPush) { target in
            ActivitySheet(
                store: store,
                runID: target.runID,
                tokens: tokens,
                onOpenSubagent: { openSubagent($0) }
            )
        }
        .onAppear {
            if appearDepth == 0 { appearDepth = path.count }
            store.start()
        }
        .onDisappear {
            store.stop()
            // Popped, not covered by a nested subagent screen: its heavy frames are no longer needed.
            if path.count < appearDepth { store.releaseFocus() }
        }
    }

    /// A nested subagent tapped inside this screen's Activity sheet: dismiss the
    /// sheet, then push it as a full screen next to this one (from `onDismiss:`).
    private func openSubagent(_ agent: SubagentSession) {
        pendingPush = .subagent(agent)
        activityTarget = nil
    }

    private func flushPendingPush() {
        guard let push = pendingPush else { return }
        pendingPush = nil
        push.perform(on: $path)
    }

    private var emptyState: some View {
        Text("This task has not started yet.")
            .font(.manta(size: Metrics.type.small))
            .foregroundColor(tokens.tx3)
            .multilineTextAlignment(.center)
            .padding(.horizontal, Metrics.spacing.sp3)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(tokens.canvas.ignoresSafeArea())
    }
}

// MARK: - Shared transcript scroll layer (BET-1062)

/// The transcript scroll layer, feeding `store.rows` to MessagingUI's
/// `TiledView(items:)` as a snapshot. There is no separate data source and no
/// change log to replay, so the BET-807/BET-1062 change-log lifetime hazard is
/// gone: the rows come straight from the store on every update, and MessagingUI
/// diffs the snapshot internally to animate changes.
///
/// One view serves both the parent chat and the read-only subagent drill-in:
/// the subagent's old chain was a strict subset of the parent's, so this
/// deletes a duplicated TiledView chain rather than adding a layer.
struct TranscriptListView<Header: View>: View {
    @ObservedObject var store: ChatSessionStore
    let tokens: Tokens
    let bottomInset: CGFloat
    @Binding var scrollPosition: TiledScrollPosition
    var onPointsFromBottom: ((CGFloat) -> Void)? = nil
    /// Open the Activity sheet for the trailing run, from the working line. nil
    /// leaves the line plain.
    var onOpenActivity: ((String) -> Void)? = nil
    @ViewBuilder var header: () -> Header

    var body: some View {
        // The blocking-card actions are delivered to the cells through the
        // SwiftUI environment (a closure-carrying `@MainActor` reference can't
        // be threaded through the cell's nonisolated `body`); the enclosing chat
        // screen injects `\.transcriptCardActions` at its call site. Read-only
        // surfaces (subagent drill-in) leave it unset → cards render inert.
        TiledView(items: store.rows, scrollPosition: $scrollPosition) { row in
            TranscriptBlockCell(item: row, tokens: tokens, onRetry: { store.retry(promptID: $0) })
        }
        .prependLoader(.loader(
            perform: { store.loadEarlier() },
            isProcessing: store.loadingEarlier
        ) {
            LoadEarlierRow(loading: store.loadingEarlier, tokens: tokens) {}
        })
        .typingIndicator(.indicator(isVisible: store.running) {
            RunningIndicator(store: store, onOpenActivity: onOpenActivity)
        })
        .additionalContentInset(
            EdgeInsets(top: 0, leading: 0, bottom: bottomInset, trailing: 0)
        )
        .onTiledScrollGeometryChange { geometry in
            onPointsFromBottom?(geometry.pointsFromBottom)
        }
        .onTapBackground { resignKeyboard() }
        .safeAreaBar(edge: .top) {
            header()
        }
    }

    /// Lower the keyboard by asking whoever holds first responder to give it
    /// up. The composer's focus binding lives inside `ComposerView` (on the
    /// parent), and routing a "please blur" signal down to it would mean
    /// threading state through a sibling view for one gesture.
    private func resignKeyboard() {
        UIApplication.shared.sendAction(
            #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

// MARK: - Permission card (answerable, §7.5)

struct PermissionCard: View {
    let permission: PermissionRequest
    let tokens: Tokens
    let onReply: (PermissionReply) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            Text("Permission needed")
                .font(.manta(size: Metrics.type.xs, weight: mantaFontWeight(Metrics.type.semibold)))
                .foregroundColor(tokens.tx4)
            Text(summary)
                .font(.manta(size: Metrics.type.body))
                .foregroundColor(tokens.tx1)
                .lineLimit(3)
            HStack(spacing: Metrics.spacing.sp2) {
                replyButton("Allow once", reply: .once, filled: true)
                replyButton("Allow always", reply: .always, filled: false)
                Spacer()
                rejectButton
            }
        }
        .padding(Metrics.spacing.sp3)
        .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radius.md)
                .stroke(tokens.borderSubtle, lineWidth: Metrics.spacing.spPx)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("permission-card")
    }

    private var summary: String {
        if let patterns = permission.patterns, !patterns.isEmpty {
            return patterns.joined(separator: " · ")
        }
        return permission.permission
    }

    private func replyButton(_ label: String, reply: PermissionReply, filled: Bool) -> some View {
        Button {
            onReply(reply)
        } label: {
            Text(label)
                .font(.manta(size: Metrics.type.small, weight: .semibold))
                .foregroundColor(filled ? tokens.onAccent : tokens.accentTx)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.vertical, Metrics.spacing.sp2)
                .background(filled ? tokens.accentSolid : tokens.accentSoft, in: Capsule())
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var rejectButton: some View {
        Button {
            onReply(.reject)
        } label: {
            Text("Reject")
                .font(.manta(size: Metrics.type.small, weight: .medium))
                .foregroundColor(tokens.danger)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.vertical, Metrics.spacing.sp2)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Question card (answerable, §7.5)

struct QuestionCard: View {
    let question: QuestionRequest
    let tokens: Tokens
    let onSubmit: ([[String]]) -> Void
    let onReject: () -> Void

    /// Per-question selected option indices (keyed by the question's position
    /// in `question.questions`) — a request can carry several questions and
    /// each keeps its own selection, so option index 0 on question A cannot
    /// bleed into question B.
    @State private var selected: [Int: Set<Int>] = [:]
    @State private var customText = ""

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp3) {
            ForEach(Array(question.questions.enumerated()), id: \.offset) { index, q in
                VStack(alignment: .leading, spacing: Metrics.spacing.sp1) {
                    if !q.header.isEmpty {
                        Text(q.header)
                            .font(.manta(size: Metrics.type.small, weight: mantaFontWeight(Metrics.type.semibold)))
                            .foregroundColor(tokens.tx1)
                    }
                    Text(q.question)
                        .font(.manta(size: Metrics.type.body))
                        .foregroundColor(tokens.tx1)
                    // Options are spaced sp2 apart (BET-1214) so each 44pt row
                    // reads as its own target.
                    VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
                        ForEach(Array(q.options.enumerated()), id: \.offset) { oi, option in
                            optionButton(questionIndex: index, optionIndex: oi, label: option.label, multi: q.multiple == true)
                        }
                    }
                }
            }
            // Always-available free text (the desktop QuestionCard shows it for
            // ANY question, not just custom:true). It must NOT be gated on its
            // own non-empty state — that gate would make the field that is its
            // only writer unreachable, so free-form questions could never be
            // answered.
            TextField("Or type your own answer…", text: $customText)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx1)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.vertical, Metrics.spacing.sp2)
                .background(tokens.inset, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            HStack {
                Button("Reject", action: onReject)
                    .font(.manta(size: Metrics.type.small, weight: .medium))
                    .foregroundColor(tokens.danger)
                    .padding(.horizontal, Metrics.spacing.sp3)
                    .padding(.vertical, Metrics.spacing.sp2)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                Spacer()
                Button { submit() } label: {
                    Text("Send")
                        .font(.manta(size: Metrics.type.small, weight: .semibold))
                        .foregroundColor(canSubmit ? tokens.onAccent : tokens.tx4)
                        .padding(.horizontal, Metrics.spacing.sp3)
                        .padding(.vertical, Metrics.spacing.sp2)
                        .background(canSubmit ? AnyShapeStyle(tokens.accentSolid) : AnyShapeStyle(tokens.inset), in: Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canSubmit)
            }
        }
        .padding(Metrics.spacing.sp3)
        .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radius.md)
                .stroke(tokens.borderSubtle, lineWidth: Metrics.spacing.spPx)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("question-card")
    }

    /// Submit is enabled when every question has a selection (or the shared
    /// free text, which counts for all) — matching the desktop canSubmitQuestion.
    private var canSubmit: Bool {
        ChatQuestionAnswers.canSubmit(
            questions: question.questions,
            selected: selected,
            customText: customText
        )
    }

    private func optionButton(questionIndex: Int, optionIndex: Int, label: String, multi: Bool) -> some View {
        let isOn = selected[questionIndex, default: []].contains(optionIndex)
        return Button {
            toggle(questionIndex: questionIndex, optionIndex: optionIndex, multi: multi)
        } label: {
            HStack(spacing: Metrics.spacing.sp2) {
                Image(systemName: isOn ? "checkmark.square.fill" : "square")
                    .font(.system(size: Metrics.type.body))
                    .foregroundColor(isOn ? tokens.accent : tokens.tx4)
                Text(label)
                    .font(.manta(size: Metrics.type.small))
                    .foregroundColor(tokens.tx1)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            // The FULL row width is the tap target — 44pt minimum (Apple's
            // minimum hit size) and a visible surface so the target is legible,
            // not merely present (BET-1214).
            .padding(.horizontal, Metrics.spacing.sp3)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
            .background(
                isOn ? AnyShapeStyle(tokens.accentSoft) : AnyShapeStyle(tokens.inset),
                in: RoundedRectangle(cornerRadius: Metrics.radius.md)
            )
        }
        .buttonStyle(.plain)
    }

    private func toggle(questionIndex: Int, optionIndex: Int, multi: Bool) {
        var perQuestion = selected[questionIndex, default: []]
        if multi {
            if perQuestion.contains(optionIndex) { perQuestion.remove(optionIndex) } else { perQuestion.insert(optionIndex) }
        } else {
            perQuestion = [optionIndex]
        }
        selected[questionIndex] = perQuestion
    }

    private func submit() {
        onSubmit(
            ChatQuestionAnswers.answers(
                questions: question.questions,
                selected: selected,
                customText: customText
            )
        )
    }
}

// MARK: - Plan card (BET-1026)

/// The plan_exit question upgraded into a dedicated card. Detection is the BOX's and EXACT (`question.plan`, set
/// when a `plan_exit` tool call matched the question's callID — never the question text), so this card REPLACES the generic QuestionCard for
/// that question and never coexists with it.
///
/// Recipes are reused, not invented: the container matches `PermissionCard`
/// / `QuestionCard` (`tokens.panel`, `Metrics.radius.md`, 1pt `borderSubtle`
/// stroke, `Metrics.spacing.sp3` padding); the feedback field is QuestionCard's
/// free-text field verbatim; the Build here / Open page buttons are
/// PermissionCard's "Allow once" / "Allow always" recipes; Keep planning is a
/// bare text button in `tx3` (not `danger` — keeping planning is not
/// destructive). All colours/spacing/radii/type resolve through the existing
/// generated tokens — no new token.
struct PlanCard: View {
    let question: QuestionRequest
    /// The session's BUILD-model name for "Ready to build · <model>".
    let buildModelName: String
    let tokens: Tokens
    let onBuildHere: (String) -> Void
    let onKeepPlanning: (String) -> Void
    let onOpenPage: () -> Void

    @State private var feedback = ""

    /// The box's plan data. A question without one is never given this card (the split is `plan != nil`).
    private var data: PlanQuestionView { question.plan ?? PlanQuestionView(title: "Plan complete", text: "") }
    /// The box's shareable page (nil when the box has no public base URL).
    private var planURL: String? { data.pageUrl }

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.spacing.sp2) {
            // Eyebrow — same recipe as PermissionCard's "Permission needed" header.
            Text("Plan ready")
                .font(.manta(size: Metrics.type.xs, weight: mantaFontWeight(Metrics.type.semibold)))
                .foregroundColor(tokens.tx4)
            Text(data.title)
                .font(.manta(size: Metrics.type.body, weight: mantaFontWeight(Metrics.type.semibold)))
                .foregroundColor(tokens.tx1)
                .lineLimit(2)
            Text(buildModelName.isEmpty ? "Ready to build" : "Ready to build · \(buildModelName)")
                .font(.manta(size: Metrics.type.twoXS))
                .foregroundColor(tokens.tx4)
            // The metrics line is hidden entirely when no plan path was recovered
            // (a plan authored via `write`/`plan` without a discoverable path) —
            // never an empty bullet, never a crash (BET-1026 decision 6).
            if let path = data.path {
                Text("\(data.steps) steps · \(data.files) files · \(path)")
                    .font(.manta(size: Metrics.type.twoXS, design: .monospaced))
                    .foregroundColor(tokens.tx3)
                    .lineLimit(1)
            }
            if let planURL {
                Button(action: onOpenPage) {
                    HStack(spacing: Metrics.spacing.sp1) {
                        Image(systemName: "link")
                            .font(.system(size: Metrics.type.twoXS))
                            .foregroundColor(tokens.accentTx)
                        Text(planURL)
                            .font(.manta(size: Metrics.type.twoXS))
                            .foregroundColor(tokens.accentTx)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .buttonStyle(.plain)
            }
            // Feedback field — QuestionCard's free-text field verbatim.
            TextField("Anything to change before we start?", text: $feedback)
                .font(.manta(size: Metrics.type.small))
                .foregroundColor(tokens.tx1)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.vertical, Metrics.spacing.sp2)
                .background(tokens.inset, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
            HStack(spacing: Metrics.spacing.sp2) {
                buildButton
                if planURL != nil { openPageButton }
                Spacer(minLength: 0)
                keepPlanningButton
            }
        }
        .padding(Metrics.spacing.sp3)
        .background(tokens.panel, in: RoundedRectangle(cornerRadius: Metrics.radius.md))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.radius.md)
                .stroke(tokens.borderSubtle, lineWidth: Metrics.spacing.spPx)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("plan-card")
    }

    /// PermissionCard's "Allow once" recipe (accent-solid capsule).
    private var buildButton: some View {
        Button { onBuildHere(feedback) } label: {
            Text("Build here")
                .font(.manta(size: Metrics.type.small, weight: .semibold))
                .foregroundColor(tokens.onAccent)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.vertical, Metrics.spacing.sp2)
                .background(tokens.accentSolid, in: Capsule())
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// PermissionCard's "Allow always" recipe (accent-soft capsule) with the
    /// spec's ↗ glyph.
    private var openPageButton: some View {
        Button(action: onOpenPage) {
            HStack(spacing: Metrics.spacing.sp1) {
                Text("Open page")
                Image(systemName: "arrow.up.right")
                    .font(.system(size: Metrics.type.small, weight: .semibold))
            }
            .font(.manta(size: Metrics.type.small, weight: .semibold))
            .foregroundColor(tokens.accentTx)
            .padding(.horizontal, Metrics.spacing.sp3)
            .padding(.vertical, Metrics.spacing.sp2)
            .background(tokens.accentSoft, in: Capsule())
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    /// "Keep planning" — bare text mirroring "Reject"'s text treatment, but in
    /// `tx3`, not `danger` (keeping planning is not destructive).
    private var keepPlanningButton: some View {
        Button { onKeepPlanning(feedback) } label: {
            Text("Keep planning")
                .font(.manta(size: Metrics.type.small, weight: .medium))
                .foregroundColor(tokens.tx3)
                .padding(.horizontal, Metrics.spacing.sp3)
                .padding(.vertical, Metrics.spacing.sp2)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
