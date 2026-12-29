import Foundation
import Combine
import UIKit

// ===========================================================================
// S4 — chat session store (BET-596).
//
// The live, observable session store the chat screen binds to, replacing the
// hardcoded `parentBlocks` fixture. It is fed from two sources:
//
//   1. The canonical `opencode:messages` transcript — the persisted source of
//      `.user` / completed `.prose` / `.steps` / subagent rows. Refetched at
//      each turn boundary so a finished turn's blocks land as real content.
//   2. The S1b `/events` stream state (MantaEventStore.sessionStates[sessionId])
//      — already interpreted by the box (§17): the running assistant text
//      (`stream:flush`), running/turnComplete, context/tokens, todos,
//      truncation, questions, and live subagent status.
//
// Permissions and questions both arrive on the interpreted stream (`sub:
// "permissions"` / `sub: "questions"`); `opencode:permissions` is only the
// seed/resync path (the 2.5s poll is gone). Both are answerable from the phone
// (S1a reply/reject RPCs). Parent and children are each their own store; a
// child store is read-only (§8a v1).
//
// Deliberately does NOT touch the event store's raw-frame handlers
// (`addRawFrameHandler`) or `resyncHandler`; resync + attention are derived
// from the @Published stream state and a connectionState transition instead,
// so the session list's + model-prefs' handlers are never clobbered.
// ===========================================================================

// ===========================================================================
// Single-writer stream merge (BET-668).
//
// The chat screen has TWO writers for the same turn state — the optimistic
// LOCAL updates (`send()`, `replyQuestion`/`rejectQuestion`) and the incoming
// interpreted-stream frames — and the stream frame used to unconditionally
// clobber the optimistic value. All the merge decisions below are PURE so
// they are unit-testable; the store applies the returned state.
// ===========================================================================

/// The subset of turn state the stream-merge decisions own.
struct ChatStreamTurnState: Equatable {
    var running: Bool
    var turnComplete: Bool
    var streamingTailID: String
    var locallyAnsweredQuestionIDs: Set<String>
    var questions: [QuestionRequest]

    init(
        running: Bool = false,
        turnComplete: Bool = false,
        streamingTailID: String = "",
        locallyAnsweredQuestionIDs: Set<String> = [],
        questions: [QuestionRequest] = []
    ) {
        self.running = running
        self.turnComplete = turnComplete
        self.streamingTailID = streamingTailID
        self.locallyAnsweredQuestionIDs = locallyAnsweredQuestionIDs
        self.questions = questions
    }
}

enum ChatStreamMerge {
    /// Apply the per-frame lifecycle facts of one interpreted-stream frame to
    /// the turn state.
    ///
    /// - `frameTurnComplete`: non-nil ONLY when THIS frame carried a completion
    ///   flag (a genuine `turnComplete` frame). This is the only thing that
    ///   resets the streaming tail — never a bare `running == false` write and
    ///   never a STALE accumulated completion left over from a previous turn.
    /// - `frameStartedRunning`: true when THIS frame began a turn (a carrying
    ///   `running` frame whose value was true) — clears any stale completion
    ///   flag from a previous turn.
    ///
    /// `running`, `questions` and the streaming-tail MINT are NOT handled here:
    /// they are read straight from the accumulated snapshot / seeded in the
    /// store. The store mints a tail id whenever a running turn has none, which
    /// subsumes the old per-frame mint edge (BET-668 review cycle 3).
    static func applying(
        frameTurnComplete: Bool?,
        frameStartedRunning: Bool,
        to state: ChatStreamTurnState
    ) -> ChatStreamTurnState {
        var s = state
        if let t = frameTurnComplete { s.turnComplete = t }
        if frameStartedRunning { s.turnComplete = false }
        // Reset the tail identity only on a genuine completion edge.
        if frameTurnComplete == true {
            s.streamingTailID = ""
        }
        return s
    }

    /// State after a FAILED `send()`: the optimistic running/tail is rolled
    /// back so the UI doesn't sit on a forever-spinner. The user's prompt is
    /// NOT lost — the caller restores the input text — so this only clears the
    /// fake "in progress" flags, leaving the question tombstones untouched.
    static func afterSendFailure(to state: ChatStreamTurnState) -> ChatStreamTurnState {
        var s = state
        s.running = false
        s.turnComplete = false
        s.streamingTailID = ""
        return s
    }
}

/// Which per-frame lifecycle facts the most recently applied stream frame
/// carried, derived from the routing `sub` and whether it targeted this
/// session. Used to separate the frame's DELTA from the accumulated snapshot
/// (which is sticky across turns).
struct ChatStreamFrameCarried: Equatable {
    /// True when this frame carried a running value (the `running` or
    /// `turnComplete` sub).
    var running: Bool
    /// True when this frame carried a completion flag (the `turnComplete` sub).
    var turnComplete: Bool
}

enum ChatStreamDelta {
    /// The carried facts of the most recently applied frame. A non-carrying
    /// sub, or a frame aimed at a different session, yields neither flag —
    /// so a republish that isn't a genuine turn-state frame (e.g. a retire or
    /// a foreign-session frame) can't apply a stale value.
    static func carried(sessionIsTarget: Bool, sub: String?) -> ChatStreamFrameCarried {
        guard sessionIsTarget else {
            return ChatStreamFrameCarried(running: false, turnComplete: false)
        }
        switch sub {
        case "running", "turnComplete":
            return ChatStreamFrameCarried(running: true, turnComplete: sub == "turnComplete")
        default:
            return ChatStreamFrameCarried(running: false, turnComplete: false)
        }
    }
}

/// Which sessions' todo cards the user has expanded, for the life of the app.
/// A chat screen (and its store) is rebuilt on every push, so the choice cannot
/// live there; a transcript cell is recycled on scroll, so it cannot live in
/// the cell either. A main-actor singleton (`static let`, the sanctioned shape
/// for one — mobile/native/AGENTS.md §5) holds it.
@MainActor
final class TodoCardExpansion {
    static let shared = TodoCardExpansion()

    private var expanded: Set<String> = []

    func isExpanded(_ sessionId: String) -> Bool {
        expanded.contains(sessionId)
    }

    func set(_ isExpanded: Bool, for sessionId: String) {
        if isExpanded { expanded.insert(sessionId) } else { expanded.remove(sessionId) }
    }
}

@MainActor
final class ChatSessionStore: ObservableObject {

    @Published private(set) var transcript: [TranscriptBlock] = []
    /// The voice notes recorded in this session (fetched on load + refreshed
    /// after a send). Their transcripts claim user messages via
    /// `buildVoiceNoteMap`, so a dictated note renders its player bubble in the
    /// transcript under the message it became (BET-1029).
    @Published private(set) var voiceNotes: [VoiceNote] = []
    /// The widget refs announced on the bus for THIS session, merged into the
    /// transcript as `.file(.widget(...))` attachments (BET-1326). Mirrors the
    /// voice-notes side channel: refs come out-of-band, claimed onto the
    /// message that produced each widget.
    @Published private(set) var widgets: [WidgetRef] = []
    /// The LAST fetched raw transcript (`opencode:messages`), kept alongside the
    /// rendered `transcript` blocks so the plan card can run its exact
    /// derivation (the plan card's data itself is the box's `question.plan`).
    /// Replaced wholesale on each fetch (loadEarlier refetches a larger tail,
    /// so `messages` is always a superset of prior values, never a stale mix).
    @Published private(set) var messages: [OpencodeMessage] = []
    @Published private(set) var inProgressText = ""
    @Published private(set) var blocks: [TranscriptBlock] = []
    /// The same transcript as `blocks`, but wrapped in `TranscriptRow` with a
    /// STABLE id (see `TranscriptRow`). This is the actual input the transcript
    /// surfaces (parent chat and subagent drill-in) feed to `TiledView`.
    /// It is intentionally NOT a `ListDataSource`: the data source is owned by
    /// each `TiledView` so its change log and the view's replay cursor share a
    /// lifetime. A store-owned one gets replayed from the beginning against a
    /// final snapshot every time a new view is created, which is the
    /// invalid-batch-updates / deque-out-of-bounds crash pair.
    @Published private(set) var rows: [TranscriptRow] = []
    /// What side chats add to this conversation; nil: nothing (off, or an older box).
    private var asks: TranscriptAsks?
    /// The questions a side chat card at the end of the transcript stands for.
    private var cardQuestionIDs: Set<String> = []
    /// Set on a side chat's internal step (`ChatTranscriptMapper.withoutBriefs`).
    var hidesBriefs = false
    /// The messages of the earlier parts shown above the live one.
    private var earlierMessages: [OpencodeMessage] = []
    @Published private(set) var running = false
    /// Bumped when a finished transcript gains or loses rows (a reply's runs giving way to its steps line, a late
    /// pill): the list only follows rows added at the end.
    @Published private(set) var changedAboveEnd = 0
    /// The run of tool calls at the very tail of the transcript while a turn
    /// runs. It is NOT a transcript row: the working line draws it (spec §1.1) and
    /// opens the Activity sheet from it. When the turn settles it becomes an
    /// ordinary row with the same id.
    @Published private(set) var trailingRun: ToolRun?
    /// The running turn's output+reasoning tokens (the working line and its sheet).
    @Published private(set) var liveTurnTokens: Double = 0
    /// The connection the loaded transcript was read on, and the steps known to precede the running turn (`WorkingLine`).
    private var transcriptConnGen: Int?
    private var preTurnSteps: Set<String> = []
    /// Whether the running turn has run any command yet, including ones that have since left the working line.
    @Published private(set) var turnRan = false
    /// Whether the transcript's todo card is expanded. Kept per session for the
    /// life of the app (`TodoCardExpansion`), so leaving and re-opening a chat
    /// does not collapse a list the user opened.
    @Published private(set) var todosExpanded = false
    @Published private(set) var turnComplete = false
    @Published private(set) var context: StreamContextPayload?
    @Published private(set) var cache: StreamCachePayload?
    @Published private(set) var truncation: StreamTruncationPayload?
    /// The turn failure to show, nil once the user dismissed THAT occurrence (see
    /// `dismissSessionError`). The box's `display` carries the sentence and, for a
    /// credential failure, the provider to reconnect.
    @Published private(set) var sessionError: StreamSessionErrorPayload?
    /// The provider retry in progress (the retry card); the box's copy.
    @Published private(set) var retry: StreamRetryPayload?
    /// The compaction card, hidden for good 3 s after it finished (`ChatCardExpiryLatch`).
    @Published private(set) var compaction: ChatCardCompactionState?
    /// The box's "Compacted while you were away" line, visible for 10 s.
    @Published private(set) var compactionNotice: ChatCardCompactionNotice?
    /// The model's own progress report (the "Blocked — needs a decision" card).
    @Published private(set) var progress: MantaProgress?
    /// The `/command` origins of this session's user messages (`commandExecuted`
    /// frames, newest 200). WS01's mapper takes them as live fallbacks.
    @Published private(set) var commandByMessageID: [String: StreamCommandExecutedPayload] = [:]
    @Published private(set) var todos: StreamTodosPayload?
    @Published private(set) var questions: [QuestionRequest] = []
    /// The names of this chat's own schedules and hooks, for the source rows of background messages (read from the box
    /// when the transcript first holds one this list cannot name). Empty until then: a row names its sender from the
    /// box's own wrapper text, else shows its label alone.
    private(set) var backgroundNames = BackgroundSourceNames()
    private var backgroundNameKeysTried = Set<String>()
    /// Ids of assistant messages that held a pending question at some point. Only grows: a background message whose reply
    /// asked the user never folds back once the question is answered.
    private(set) var askedMessageIDs = Set<String>()
    @Published private(set) var permissions: [PermissionRequest] = []
    @Published private(set) var planOn: Bool?
    @Published private(set) var subagents: [StreamSubagentPayload] = []
    /// The session's durable outbox rows, FIFO in submit order. A prompt a
    /// user committed but the box has not acknowledged — `waiting` while a turn
    /// runs (or after a relaunch), `sending` while its POST is in flight, and
    /// `failed` (tap-to-retry) when the POST did not land. Persisted through
    /// `PendingPromptStore`; drained one per idle edge — never POSTed while
    /// `running`, which is what used to implicitly abort the in-flight turn.
    @Published private(set) var pendingPrompts: [PendingPrompt] = []
    /// `pendingPrompts` as this screen last read or wrote it (see `PendingPromptStore.merging`).
    private var savedPrompts: [PendingPrompt] = []
    /// The messages the box is holding for this session — sent while a turn
    /// ran ("Now" / "After this turn") and not yet delivered. Rendered by the
    /// pending card from the box's `inbox` frame + `opencode:inbox`, under the
    /// K3 acceptance rule (`InboxTracker`); never built from raw events.
    /// Always empty for a read-only (child) session.
    @Published private(set) var inboxItems: [InboxItem] = []
    /// Pending messages with an action (Send now / Wait / ×) in flight — their
    /// buttons are disabled so a double tap cannot fire the action twice.
    @Published private(set) var inboxBusyIDs: Set<String> = []
    @Published private(set) var loading = false
    @Published private(set) var loadFailed = false
    /// True while the box was connected and the stream dropped (mirrors
    /// MantaEventStore.degraded). Drives the chat screen's "Connection lost —
    /// reconnecting…" banner so an offline hit does not read as "the model is
    /// quiet". Consumed only; reconnect machinery is owned by the event store.
    @Published private(set) var degraded = false
    /// A one-shot user-facing message bus for failed chat actions: views set it,
    /// the composer surfaces it through its existing hint capsule and clears it.
    /// It is deliberately settable from views because it is a bus, not store
    /// state — a failed abort/compact/clear/fork/delete must not fail silently.
    @Published var actionHint: String?
    /// True while a canonical transcript refetch (or the initial load) is in
    /// flight. Drives the ambient hairline sweep on the composer's top divider
    /// (BET-630, D1) — distinct from `running`, which drives the working row.
    @Published private(set) var refreshing = false
    /// True when the transcript on screen is a WINDOW onto a longer history —
    /// i.e. the box returned a full page, so older messages exist. Drives the
    /// "Load earlier messages" affordance at the top of the transcript.
    @Published private(set) var hasEarlier = false
    /// True while a `loadEarlier()` widening fetch is in flight.
    @Published private(set) var loadingEarlier = false

    // MARK: - WS02 state

    /// Who may change this conversation (`.resolving` until the box has said). Read
    /// ONLY through `isBackgroundJobReadOnly` / `canMutate` / this value by other
    /// features (composer, overflow sheet).
    @Published private(set) var mutationPolicy: ChatCardMutationPolicy
    /// Jump-to-message state (C2 `.message`): the phase, and the row to highlight.
    @Published private(set) var focusPhase: ChatCardFocusPhase = .none
    @Published private(set) var focusedRowID: String?
    /// The app's one capability reader (`chat-cards-1` and every later id).
    let capabilities: BoxCapabilitiesStore
    /// Whether the box has the chat-cards capability: true / false (an older box) /
    /// nil (not known yet). Republished here so views observe one object; the store's
    /// own guards read `capabilities` directly (synchronous).
    @Published private(set) var chatCardsAvailable: Bool?
    /// Whether the box has `transcript-runs-1`: true / false (an older box) / nil (not known yet). The Activity sheet's
    /// "update your box" note reads it: a neutral line on a current box is transient, not a reason to update.
    @Published private(set) var transcriptRunsAvailable: Bool?
    private var inboxActionsAvailable: Bool {
        capabilities.has(.chatCards) == true
    }

    /// The messages the transcript is mapped from: `messages`, or — while a message
    /// is focused — the slice of it that starts at the target.
    private(set) var presentedMessages: [OpencodeMessage] = []

    /// A background job's session is read-only; the bar replaces the composer.
    var isBackgroundJobReadOnly: Bool { mutationPolicy == .readOnlyJob }
    /// What the composer's `acceptsInput` follows (true while resolving, false only for a job).
    var composerAcceptsInput: Bool { ChatCardMutationGate.composerAcceptsInput(mutationPolicy) }
    /// Whether a user action may change this conversation right now.
    var canMutate: Bool { !isReadOnly && mutationPolicy == .allowed }

    private static let earlierFailedHint = "Couldn't load earlier messages — check the connection"

    /// How many of the most recent messages the first fetch asks for. A session
    /// open used to pull the ENTIRE history — hundreds of KB on a long session,
    /// almost all of it scrolled far out of view. One screenful is ~3-6 blocks,
    /// so 30 messages is several screens of headroom.
    static let initialMessageLimit = 30
    /// Each "load earlier" tap widens the window by this much. opencode has no
    /// working cursor on this endpoint (`before` is declared but 400s), so
    /// paging = re-asking for a bigger tail. Wasteful in principle, bounded and
    /// simple in practice — and it only happens when the user asks for it.
    static let earlierMessageStep = 50

    /// The live session. It changes when the conversation continues in a new one (`move(to:)`); the store stays.
    @Published private(set) var sessionId: String
    let isReadOnly: Bool
    /// Stable across moves: the key this screen holds its stream focus under.
    private let focusOwner: String
    private var onScreen = false

    // MARK: - One conversation, several sessions (`handoff-thread-1`)

    /// nil on a read-only surface, on an older box, and until the box has been asked.
    @Published private var thread: ChatThread?
    /// The earlier parts' rows, drawn above the live part's.
    private var earlierBlocks: [TranscriptBlock] = []
    private var earlierNotes: [String: [VoiceNote]] = [:]
    private var earlierChildIDs: Set<String> = []
    /// The earlier rows are cut down to a focused message.
    private var earlierSliced = false
    private var earlierRefetch: [String: Task<Void, Never>] = [:]
    /// A successful read of the live part since it became live.
    private var liveFetched = false
    private var readingThread = false
    /// Asked again while a read was under way: that answer may be older than the question.
    private var rereadThread = false
    private var threadReadRetries = 0

    // MARK: - The handoff row and the composer's pause (one-conversation spec §4)

    /// What stands at the end of the thread, as last answered by the box (`thread:get`, or its records on a box
    /// without `handoff-run-1`). Never worked out or timed here; it stays until the box answers again.
    @Published private(set) var handoffReading: HandoffReading?
    private var recordsReading: HandoffReading?
    var handoffRow: HandoffThreadState? { handoffReading?.row?.pausing(boxQueues: boxQueuesHandoff) }
    var handoffPaused: Bool { handoffRow?.paused == true }
    /// What VoiceOver is told: the box's answer with `handoffRow`, never the raw row.
    var announcedHandoff: HandoffReading? {
        handoffReading.map { HandoffReading(sessionId: $0.sessionId, row: handoffRow) }
    }
    /// False until the box has said so: an unknown box pauses, as an older one does.
    private var boxQueuesHandoff: Bool { capabilities.has(.handoffQueue) == true }
    /// A handoff is under way and the box holds what is sent until it ends.
    var handingOff: Bool { boxQueuesHandoff && handoffRow?.state == .running }

    /// A command or a retry while the composer is paused does nothing and says so.
    func refusedWhilePaused() -> Bool {
        guard handoffPaused else { return false }
        actionHint = HandoffWords.blocked
        return true
    }
    /// The token of the jump being walked through the earlier parts.
    private var walkingFocus: Int?
    /// The session holding the message being jumped to, when the link said which.
    private var focusPartID: String?
    /// The box has never been able to say which sessions form this conversation.
    private var threadLookupFailed = false
    /// The automatic read of an earlier part failed: "Load earlier" is the retry, not every refresh.
    private var openReadFailed = false
    /// A jump that landed on a handoff message: the screen shows it and clears this.
    @Published var handoffToOpen: TranscriptHandoffRow?
    /// Every session of the conversation on screen.
    var threadSessionIDs: Set<String> { Set(thread?.chain ?? [sessionId]) }
    private var liveComplete: Bool { liveFetched && !windowHasEarlier }

    private let api: MantaAPIClient
    private let eventStore: MantaEventStore
    /// The box-wide live store this session's widgets are read from (nil on a
    /// read-only surface, where no widget is ever live). Kept so the session
    /// can sink on its own widget announcements (BET-1326).
    private let widgetLiveStore: WidgetLiveStore?
    private var cancellables: Set<AnyCancellable> = []
    private var runningSince: Date?
    /// Stable id for the streaming `.prose` tail, fixed for the life of one
    /// turn. The tail's TEXT grows every delta, so a content-derived id would
    /// change each time and thrash TiledView; this id doesn't. Reset when the
    /// turn ends and the tail is absorbed into the canonical transcript.
    private(set) var streamingTailID: String = ""
    /// The last `toolRuns` rebuild count this store has acted on (a canonical rebuild retired run ids: re-map + refetch once).
    private var lastRunRebuildSeq = 0
    /// True once a stale-membership answer has already triggered its one extra refetch (cleared by a clean answer).
    private var staleMembershipRefetched = false
    /// Question ids the user answered/rejected on-device. The incoming stream
    /// keeps publishing an answered question until the box catches up, so this
    /// tombstone set filters it out locally in the meantime (BET-668); an id
    /// leaves the set once the box stops publishing it.
    private var locallyAnsweredQuestionIDs: Set<String> = []
    /// True between `send()` and the box's first running acknowledgment. While
    /// set, the snapshot's accumulated `running` (still the previous turn's
    /// `false`) must not clobber the optimistic `true` — but once the box
    /// reports running at all, the snapshot is authoritative.
    private var optimisticRunning = false
    /// The transcript-derived context breakdown (`opencode:context`), fetched
    /// on session open so an idle conversation shows its meter immediately.
    /// The live `stream/context` frame is the single preferred source; this is
    /// only the fallback that fills the gap while (or in place of) such a
    /// frame (BET-1030). nil when a brand-new/never-billed session returns
    /// null, or the RPC failed — the meter then stays blank, as before.
    private var transcriptContext: StreamContextPayload?
    /// The open-time `opencode:cache` fallback (an idle session has no frame coming).
    private var transcriptCache: StreamCachePayload?
    /// The last `runningSetSeq` this store has folded into its running state. A
    /// change in it means the box has (re)stated the authoritative running set
    /// since `send()` stamped `optimisticRunning`, so the optimistic flag must
    /// yield (BET-922).
    private var lastRunningSetSeq = 0
    private var didRunOnce = false
    /// Test seams (internal, readable via `@testable`): count one-time vs
    /// resumable work so tests can assert the split without touching live
    /// timers or the network.
    private(set) var transcriptFetchCount = 0
    private var lastRunning: Bool?
    private var lastComplete: Bool?
    /// What the pending card shows and which answers it may still accept (K3).
    private var inboxTracker = InboxTracker()
    /// Monotonic count of FULL turned completions (BET-752 task 5). Increments
    /// at most once per turn: a multi-message turn emits a `turnComplete`
    /// frame per `message.updated`, so the raw `turnComplete` value flaps
    /// true repeatedly; the view used to fire a success haptic on every
    /// false→true edge. The store now coalesces those into ONE completion per
    /// turn, re-armed only when a genuinely new turn begins (a running start,
    /// or a `send()`). The view fires the haptic off this counter instead.
    @Published private(set) var turnCompletionCount = 0
    /// True until the current turn's completion has been counted once; re-armed
    /// when a new turn begins. Until a new turn, further `turnComplete` edges
    /// of the same turn are ignored (deduped per turn).
    private var completionArmed = true
    /// The permissions payload most recently folded into `permissions`. The
    /// accumulated snapshot is sticky and this sink fires on every stream change,
    /// so applying it unconditionally would clobber whatever `refreshPermissions()`
    /// (seed/resync) just wrote. Edge-triggering on the VALUE — rather than on the
    /// frame stamp, a single slot that a later frame or a transcript retirement can
    /// overwrite before this deferred sink reads it — applies every genuine
    /// permissions frame exactly once and nothing else.
    private var lastAppliedPermissions: StreamPermissionsPayload?
    /// How many recent messages the CURRENT window covers. Every refetch reuses
    /// it, so a turn-boundary refresh never silently collapses a window the
    /// user widened.
    private var messageLimit = ChatSessionStore.initialMessageLimit
    /// One transcript fetch at a time. Three independent triggers (first load,
    /// connection, turn boundary) used to fire concurrently on open and pull the
    /// same transcript three times over. `fetchPending` remembers that a trigger
    /// arrived mid-flight so the refresh still happens — exactly once — after.
    private var fetchInFlight = false
    private var fetchPending = false
    /// The message-id → voice-note association, recomputed whenever the message
    /// window or the notes change. Baked into `transcript` at mapping time
    /// (BET-1029).
    private var voiceNoteMap: [String: VoiceNote] = [:]
    /// The connection sink replays its CURRENT value on subscribe, so without
    /// this the store fired a "reconnect" refetch before `start()` had even run.
    /// Only a genuine drop→connect transition is a resync.
    private var wasConnected: Bool?
    /// The most recent non-empty `todowrite` in the fetched transcript — the todo
    /// card's fallback when no live todo frame has arrived (a reopened session).
    private var transcriptTodos: [StreamTodoItem]?
    /// The todo list the user dismissed by sending a prompt while it was all
    /// terminal. The card stays hidden until the list changes.
    private var todosDismissed: [StreamTodoItem]?
    /// Child sessions the transcript's task calls / the live subagent frames
    /// name. Their busy state decides a task row's status (spec §5).
    private var transcriptChildIDs: Set<String> = []
    private var liveChildIDs: Set<String> = []
    /// Child session id → busy, as the event store last reported it. A missing
    /// key means unknown.
    private(set) var childRunning: [String: Bool] = [:]
    /// Child session id → background-job status, fed in by the chat screen from
    /// its job list.
    /// The artifacts of the project whose conversation this is; empty for any other chat.
    private var replyArtifacts: [ReadyArtifact] = []
    private(set) var taskJobs: [String: DelegateJob] = [:]
    private let replyStepsCache = ReplyStepsCache()
    private(set) var jobStatusByChild: [String: String] = [:]
    /// Background-job id → status, so a `delegate` call can be linked to its job
    /// by the id in its output.
    private(set) var jobStatusByID: [String: String] = [:]

    // WS02 private state
    private var compactionLatch: ChatCardExpiryLatch?
    private var noticeLatch: ChatCardExpiryLatch?
    private var compactionExpiry: Task<Void, Never>?
    private var noticeExpiry: Task<Void, Never>?
    private var lastTranscriptStaleSeq: Int?
    /// The `sessionErrorSeq` the user dismissed.
    private var dismissedSessionErrorSeq: Int?
    private var focusToken = 0
    private var focusTargetID: String?
    private var highlightClear: Task<Void, Never>?
    /// Whether the fetched window is a view onto longer history (before the focus
    /// slice is taken into account).
    private var windowHasEarlier = false
    private var focusSliceOffset = 0
    private var highlightedToken: Int?

    init(
        sessionId: String,
        eventStore: MantaEventStore,
        api: MantaAPIClient,
        widgetLiveStore: WidgetLiveStore? = nil,
        isReadOnly: Bool = false,
        mutationPolicy: ChatCardMutationPolicy = .resolving,
        capabilities: BoxCapabilitiesStore? = nil
    ) {
        self.sessionId = sessionId
        self.focusOwner = sessionId
        self.eventStore = eventStore
        self.api = api
        self.widgetLiveStore = widgetLiveStore
        self.isReadOnly = isReadOnly
        self.mutationPolicy = mutationPolicy
        self.capabilities = capabilities ?? BoxCapabilitiesStore.shared
        // A rebuild that happened before this store opened is not news to it.
        self.lastRunRebuildSeq = eventStore.sessionStates[sessionId]?.liveRuns.rebuildSeq ?? 0
        self.capabilities.$state
            .map { $0.known.map { $0.has(.chatCards) } }
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] available in self?.chatCardsAvailable = available }
            .store(in: &cancellables)
        self.capabilities.$state
            .map { $0.known.map { $0.has(.transcriptRuns) } }
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] available in self?.transcriptRunsAvailable = available }
            .store(in: &cancellables)
        // The box's transcript view (turn footers, truncation) arrives only on a `view: true` fetch: when the capability
        // list turns out to include it AFTER the first fetch went out without, fetch again so footers appear.
        self.capabilities.$state
            .map { $0.known?.has(.transcriptView) == true }
            .removeDuplicates()
            .dropFirst()
            .filter { $0 }
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.scheduleRefetch() }
            .store(in: &cancellables)
        // Same for the conversation's earlier parts.
        self.capabilities.$state
            .map { $0.known?.has(.handoffThread) == true }
            .removeDuplicates()
            .filter { $0 }
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.refreshThread() }
            .store(in: &cancellables)
        // The row and the pause are read again on every `handoff` event of this conversation.
        if !isReadOnly {
            eventStore.handoffUpdates
                .receive(on: DispatchQueue.main)
                .sink { [weak self] event in self?.handleHandoff(event) }
                .store(in: &cancellables)
            self.capabilities.$state
                .map { $0.known?.has(.handoffRun) }
                .removeDuplicates()
                .receive(on: DispatchQueue.main)
                .sink { [weak self] _ in
                    self?.publishRecordsReading()
                    self?.refreshThread()
                }
                .store(in: &cancellables)
        }

        // Per-session subscription (BET-672): the event store announces a change per SESSION, and only when
        // that session's state really changed, so a chunk for another session never reaches `applyStreamState`
        // (that used to force a full transcript re-map in the open chat for every flush anywhere in the box).
        //
        // A task row's status also depends on whether its CHILD session is busy: a change to a child this
        // transcript names (running edges only) re-checks the busy map. `refreshChildRunning` compares first,
        // so it does nothing unless a child actually changed.
        //
        // The seed is the old `@Published` replay: a session that already has state when this store is
        // built applies it once (`applyStreamState`'s first call is the initial snapshot, not an edge).
        let seed: AnyPublisher<MantaSessionChange, Never> = eventStore.sessionStates[sessionId] != nil
            ? Just(MantaSessionChange(sessionId: sessionId, sub: nil)).eraseToAnyPublisher()
            : Empty<MantaSessionChange, Never>().eraseToAnyPublisher()
        Publishers.Merge(seed, eventStore.sessionChanges)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] change in
                guard let self else { return }
                if change.sessionId == self.sessionId {
                    self.applyStreamState()
                } else if change.touchesRunning, change.isGlobal || self.tracksChild(change.sessionId) {
                    self.refreshChildRunning(self.eventStore.sessionStates)
                } else if change.sub != nil, change.sub != "runningSet" {
                    self.refetchEarlierPartSoon(change.sessionId)
                }
            }
            .store(in: &cancellables)

        eventStore.$connectionState
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in self?.handleConnection(state) }
            .store(in: &cancellables)

        todosExpanded = TodoCardExpansion.shared.isExpanded(sessionId)

        // The pending-message list rides its own frame (K3), not the session's
        // stream state: each frame is the FULL list stamped (epoch, rev) and
        // `InboxTracker` decides whether it supersedes what is shown. A read-only
        // child session has no composer and so no pending messages.
        if !isReadOnly {
            eventStore.inboxFrames
                .filter { [weak self] in $0.sessionId == self?.sessionId }
                .receive(on: DispatchQueue.main)
                .sink { [weak self] frame in self?.handleInboxFrame(frame) }
                .store(in: &cancellables)
        }

        // Degraded state feeds the chat banner; distinct values only, so a
        // republished identical value does not re-render the banner.
        eventStore.$degraded
            .removeDuplicates()
            .sink { [weak self] d in self?.degraded = d }
            .store(in: &cancellables)

        // A new widget announced for this session (route through the box-wide
        // store) re-merges the transcript. The store's `$widgets` replays its
        // current value on subscribe, so an open session picks up widgets that
        // arrived before it was created.
        if let widgetLiveStore {
            widgetLiveStore.$widgets
                .receive(on: DispatchQueue.main)
                .removeDuplicates()
                .sink { [weak self] _ in self?.refreshWidgets() }
                .store(in: &cancellables)
        }

        // WS01 M-01-3: live media changing for THIS session re-maps the transcript;
        // so does flipping "show reasoning & full output" — which also REFETCHES,
        // because the slim fetch drops reasoning parts (M-01-7 / D22).
        TranscriptMediaStore.shared.$sessions
            .map { [weak self] sessions in self.flatMap { sessions[$0.sessionId] } }
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.remap() }
            .store(in: &cancellables)
        NotificationCenter.default.publisher(for: TranscriptDisplayOptions.didChange)
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in
                self?.scheduleRefetch()
                self?.remapEarlier()
                self?.remap()
            }
            .store(in: &cancellables)

        // The model's progress report changed (the "Blocked" card). Read-only
        // child stores never show it.
        if !isReadOnly {
            eventStore.progressUpdates
                .filter { [weak self] in $0 == self?.sessionId }
                .receive(on: DispatchQueue.main)
                .sink { [weak self] _ in self?.refreshProgress() }
                .store(in: &cancellables)
        }
    }

    // MARK: - Lifecycle

    /// Begin loading the session. One-time setup is split from resumable work:
    /// the initial transcript fetch runs once under the `didRunOnce` guard, so
    /// a subagent push (`stop`) then pop (`start`) does not re-fetch.
    func start() {
        // FIRST: ask the box for this session's heavy stream frames, before anything fetches its transcript, so no
        // chunk can fall between the fetch and the focus taking effect (C1 ordering rule). The focus stays until
        // the screen is really left (`releaseFocus`) — a push to a subagent screen is not leaving.
        onScreen = true
        eventStore.setFocus(owner: focusOwner, sessions: [sessionId])
        if !didRunOnce {
            didRunOnce = true
            load()
            refreshContextFromTranscript()
            refreshInbox()
            refreshProgress()
            refreshThread()
            Task { await capabilities.refresh() }
        }
        // Register as an observer so the event store knows a consumer is
        // attached (BET-672): a session it completes with NO observer has its
        // accumulated stream chunks evicted to bound memory.
        eventStore.registerSession(sessionId)
    }

    /// The screen is really gone (popped, not covered): this session no longer needs its heavy frames.
    func releaseFocus() {
        eventStore.clearFocus(owner: focusOwner)
    }

    func stop() {
        // The session is leaving the screen: it is no longer a consumer of
        // this session's stream chunks. A push is not a dismissal — the child
        // subagent screen owns ITS OWN store (BET-1024), so nothing here
        // touches any child; this releases the parent's own resources only.
        onScreen = false
        eventStore.unregisterSession(sessionId)
        earlierRefetch.values.forEach { $0.cancel() }
        earlierRefetch = [:]
        compactionExpiry?.cancel()
        noticeExpiry?.cancel()
        compactionExpiry = nil
        noticeExpiry = nil
        // A cancelled timer must not leave its key "scheduled": the latch would then
        // never start another one after a push/pop, and the line would stay pinned.
        // Leaving the screen ends the hold.
        if let key = compactionLatch?.scheduled { expireCompaction(key) }
        if let key = noticeLatch?.scheduled { expireNotice(key) }
        highlightClear?.cancel()
        highlightClear = nil
        // A jump in progress does not outlive the screen.
        if focusPhase != .none { endFocus() }
    }

    func load() {
        guard !loading else { return }
        loading = true
        refreshing = true
        // Surface any prompts this session still has outstanding (a failed or
        // waiting send from a previous visit). The rows render from the outbox;
        // a relaunch has already migrated stale `waiting`/`sending` rows to
        // `.failed` via `PendingPromptStore.failStaleOnLaunch`.
        pendingPrompts = PendingPromptStore.prompts(for: sessionId, in: PendingPromptStore.load())
        savedPrompts = pendingPrompts
        Task {
            await fetchTranscript(isFirstLoad: true)
            // Cleared HERE, not inside the fetch: the fetch can return early
            // (a refetch already in flight serves this load), and every one of
            // those paths must still take the screen off its skeleton.
            await MainActor.run { loading = false }
            if !isReadOnly {
                await refreshPermissions()
                await refreshVoiceNotes()
            }
        }
    }

    /// Fetch the transcript-derived context breakdown (`opencode:context`) on
    /// session open so an idle conversation shows its context meter immediately
    /// (BET-1030). The box derives it from the persisted transcript and returns
    /// null when there is no billed assistant turn yet (or the RPC fails — a
    /// non-fatal no-op). Reconciliation lives in `applyStreamState` + here: the
    /// live `stream/context` frame wins when present; the RPC value is the
    /// idle/open fallback.
    private func refreshContextFromTranscript() {
        let sid = sessionId
        Task {
            let payload = try? await api.context(sessionId: sid)
            let cachePayload = try? await api.opencodeCache(sessionId: sid)
            await MainActor.run {
                guard sid == sessionId else { return }
                transcriptCache = cachePayload
                if eventStore.sessionStates[sessionId]?.cache == nil { cache = cachePayload }
                transcriptContext = payload
                // Only publish when the live frame has not already filled the
                // meter — the stream/context frame is the preferred source.
                if eventStore.sessionStates[sessionId]?.context == nil {
                    context = payload
                }
            }
        }
    }

    /// Widen the window by `earlierMessageStep` and re-render. No-op while a
    /// widening is already running or when the whole history is already shown.
    func loadEarlier() {
        // While a message is focused the earlier messages are ALREADY loaded (the
        // slice just hides them): reveal them, and only widen when there are none.
        if case .presented = focusPhase {
            loadEarlierWhileFocused()
            return
        }
        guard hasEarlier, !loadingEarlier else { return }
        loadingEarlier = true
        switch earlierStep {
        case .read(let part, let limit):
            Task {
                await readPart(part, limit: limit)
                loadingEarlier = false
            }
            return
        case .lookUp:
            Task {
                await readThread()
                loadingEarlier = false
                openEarlierPartIfShort()
            }
            return
        case .widenLive, nil:
            break
        }
        messageLimit += ChatSessionStore.earlierMessageStep
        Task {
            await fetchTranscript(isFirstLoad: false)
            await MainActor.run { loadingEarlier = false }
        }
    }

    /// Run `work`, failing if it has not finished within `seconds`.
    private static func withTimeout<T: Sendable>(
        seconds: Double,
        _ work: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask { try await work() }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                throw MantaError.transport("timed out")
            }
            guard let first = try await group.next() else {
                throw MantaError.transport("no result")
            }
            group.cancelAll()
            return first
        }
    }

    // MARK: - Stream state application

    private func applyStreamState() {
        guard let s = eventStore.sessionStates[sessionId] else { return }

        // `@Published` fires on EVERY assignment, and this runs once per streamed chunk: only publish what
        // really changed, so a chunk wakes the views that show the streamed text and nothing else.
        let liveText = s.liveText
        if inProgressText != liveText { inProgressText = liveText }

        // Fields that are copied straight through from the latest frame (the
        // stream is the single writer for these — no optimistic value to
        // protect).
        // The live `stream/context` frame is the preferred source; the
        // transcript-derived `opencode:context` fallback (BET-1030) fills the
        // meter for an idle conversation on open, when no such frame has
        // arrived yet.
        let nextContext = s.context ?? transcriptContext
        if context != nextContext { context = nextContext }
        if let c = s.cache ?? transcriptCache, cache != c { cache = c }
        let truncationChanged = truncation != s.truncation
        if truncationChanged { truncation = s.truncation }
        // The failure shows until the user dismisses THAT occurrence: a later
        // frame — even an identical payload — has a higher sequence number.
        let nextSessionError = s.sessionErrorSeq == dismissedSessionErrorSeq ? nil : s.sessionError
        if sessionError != nextSessionError { sessionError = nextSessionError }
        let commandsChanged = applyChatCards(from: s)
        if todos != s.todos { todos = s.todos }
        if subagents != s.subagents { subagents = s.subagents }
        liveChildIDs = Set(s.subagents.map(\.childSessionId))
        updateChildRunning(eventStore.sessionStates)
        if planOn != s.planOn { planOn = s.planOn }

        // Which frame (if any) just changed this session's stream state. The
        // change notification fires on every republish, so the stamp only
        // counts when it names THIS session; retirement nulls it so a stale
        // frame never replays over optimistic state.
        let stamp = eventStore.lastStreamFrame
        let carried = ChatStreamDelta.carried(sessionIsTarget: stamp?.sessionId == sessionId, sub: stamp?.sub)

        // --- running: the accumulated snapshot is authoritative, seeded when
        // a session is opened (a mid-turn session shows its working indicator),
        // EXCEPT the optimistic `true` `send()` just set — which the snapshot's
        // stale previous-turn `false` must not clobber while the box hasn't yet
        // confirmed. Reading the snapshot (not a per-frame stamp) also makes
        // this robust to frames that coalesce between publishes.
        // The box's authoritative running set supersedes the optimistic stamp
        // `send()` set — without this, a send whose acknowledging frame was
        // missed leaves the working row lit forever (BET-922).
        let seq = eventStore.runningSetSeq
        if seq != lastRunningSetSeq {
            lastRunningSetSeq = seq
            optimisticRunning = false
        }
        if optimisticRunning, (carried.running || s.running == true) {
            optimisticRunning = false
        }
        let nextRunning = optimisticRunning ? true : (s.running == true)
        if running != nextRunning { running = nextRunning }

        // --- questions: the accumulated snapshot's pending questions, filtered
        // against the tombstone set (so an answered/rejected card is held until
        // the box catches up) and aged only when an actual payload exists.
        // Seeded on open — a session with a question already waiting shows its
        // card immediately.
        if let questionPayload = s.questions {
            let incoming = questionPayload.questions
            locallyAnsweredQuestionIDs.formIntersection(Set(incoming.map(\.id)))
            let visibleQuestions = incoming.filter { !locallyAnsweredQuestionIDs.contains($0.id) }
            if questions != visibleQuestions { questions = visibleQuestions }
        }
        // A question waiting on one of the reply messages of a background message keeps that message's row open for good.
        let askingNow = Set(questions.compactMap { $0.tool?.messageID })
        let askingChanged = !askingNow.isSubset(of: askedMessageIDs)
        if askingChanged { askedMessageIDs.formUnion(askingNow) }

        // --- permissions: live updates ride the interpreted stream. Unlike
        // questions there is no locally-answered tombstone filter — instead
        // the payload is edge-triggered against `lastAppliedPermissions`
        // (see its doc comment for why the frame stamp alone is not a safe
        // trigger). Applying it unconditionally would clobber whatever
        // `refreshPermissions()` just repaired on reconnect and briefly
        // resurrect an answered permission before its `permission.replied`
        // frame lands; gating on the stamp instead can silently DROP a
        // genuine permissions frame if a later frame or a transcript
        // retirement overwrites the stamp before this deferred sink reads
        // it. Edge-triggering on the value has neither failure mode.
        if let p = s.permissions, p != lastAppliedPermissions {
            lastAppliedPermissions = p
            if permissions != p.permissions { permissions = p.permissions }
        }

        // --- the turn lifecycle (`turnComplete` flag + streaming-tail RESET)
        // is per-frame: only a genuine `turnComplete` frame clears the tail.
        // `running` and `questions` are NOT touched by this merge (handled
        // above), and neither is the tail MINT (handled below).
        let frameStartedRunning = carried.running && (s.running == true)
        if frameStartedRunning { dismissedSessionErrorSeq = nil }
        let merged = ChatStreamMerge.applying(
            frameTurnComplete: carried.turnComplete ? s.turnComplete : nil,
            frameStartedRunning: frameStartedRunning,
            to: ChatStreamTurnState(
                running: running,
                turnComplete: turnComplete,
                streamingTailID: streamingTailID,
                locallyAnsweredQuestionIDs: locallyAnsweredQuestionIDs,
                questions: questions
            )
        )
        if turnComplete != merged.turnComplete { turnComplete = merged.turnComplete }
        streamingTailID = merged.streamingTailID
        // Seed a stable tail id whenever a running turn has none — however we
        // learned it is running: a fresh turn edge, a mid-turn session open
        // (seeded from the snapshot), or a stamp nulled between a running frame
        // and its deferred sink. A non-empty id is kept, so the streaming row
        // is never replaced mid-turn.
        if running, streamingTailID.isEmpty {
            streamingTailID = "live-\(sessionId)-\(UUID().uuidString)"
        }
        // Prefer the box's turn start; keep the optimistic stamp `send()` set
        // until the first frame confirms it, but never invent one. The box only
        // ever announces a running session together with the instant that turn
        // started, so an absent start means we genuinely do not know one — and
        // falling back to "now" is what made a force-quit relaunch restart the
        // timer from zero. An unknown start renders no timer, which is honest.
        runningSince = running ? (s.runningSince ?? runningSince) : nil

        // The session just went idle (stream fold set `running = false`): any
        // pending prompt may now be sent. Guard-based, so firing on whichever
        // path folded running down is harmless — a second call is a no-op while
        // running (the drain's deliver sets it optimistically) or an empty box.
        drainPendingPromptIfIdle()

        // Refetch the canonical transcript at turn boundaries so a finished
        // turn's blocks (steps/prose/subagents) land as real content. The fetch
        // itself retires the live text it now covers (see `fetchTranscript`) —
        // absorption is an explicit step, not something the refetch does for
        // free. Assuming it was free is what rendered every finished answer
        // twice (BET-655).
        //
        // The FIRST call here is not a transition, it is the initial snapshot:
        // `@Published` replays its current value the moment we subscribe, which
        // is before `start()` runs. Seeding without fetching is what stops a
        // session open from pulling the same transcript two extra times.
        let firstSnapshot = lastRunning == nil && lastComplete == nil
        let runningChanged = running != lastRunning
        let completeChanged = turnComplete != lastComplete
        lastRunning = running
        lastComplete = turnComplete
        if !firstSnapshot {
            if runningChanged && running { scheduleRefetch() }
            if completeChanged && turnComplete { scheduleRefetch() }
            // The conversation's parts were never read (the read failed): ask again.
            if completeChanged && turnComplete && thread == nil { refreshThread() }
        }
        let wentIdle = runningChanged && !running

        // --- once-per-turn completion signal (BET-752 task 5). A multi-message
        // turn emits a `turnComplete` frame per `message.updated`, so the raw
        // false→true edge flaps several times in one turn — and the chat screen
        // used to fire a success haptic on EVERY edge. Coalesce to ONE
        // completion per TURN: count a fresh completion edge only while the
        // latch is armed, then disarm. `send()` re-arms it (a user submit IS a
        // new turn); the latch also starts armed, so a session opened mid-turn
        // still counts its first completion. The view fires the haptic off
        // `turnCompletionCount` instead of the raw `turnComplete` value.
        if completeChanged && turnComplete && completionArmed {
            turnCompletionCount += 1
            completionArmed = false
        }

        // The mapper's live inputs (`/command` origins, the latest truncation
        // warning, the running gate on the last turn's footer) changed: re-map the
        // canonical messages, not just the tail (WS01 M-01-3).
        // A canonical rebuild of the box's run ledger retired run ids (a guessed boundary was repaired): the canonical rows
        // are re-mapped against the new membership and the transcript is re-read once.
        let rebuilt = s.liveRuns.rebuildSeq != lastRunRebuildSeq
        if rebuilt {
            lastRunRebuildSeq = s.liveRuns.rebuildSeq
            scheduleRefetch()
        }
        if commandsChanged || truncationChanged || wentIdle || rebuilt || askingChanged {
            remap()
        } else {
            rebuildBlocks()
        }
    }

    private func handleConnection(_ state: MantaConnectionState) {
        // A healthy RECONNECT means missed state should be re-fetched, exactly
        // what resyncHandler would do — but derived here so we never steal the
        // event store's single-owner resync slot from the session list.
        //
        // Only a drop→connect transition counts. The sink replays the current
        // value on subscribe, so treating every `.connected` as a resync fired
        // a full transcript fetch at construction, racing the one `start()` was
        // about to make.
        let connected = state == .connected
        let wasDisconnected = wasConnected == false
        wasConnected = connected
        // A dropped or new connection can leave the count unknown: don't keep showing the last one.
        updateLiveTurnTokens(sendingNewTurn: false)
        if connected && wasDisconnected {
            scheduleRefetch()
            // Anything asked of the box before the reconnect may be a dead
            // server's word: invalidate those answers, then re-read (K3).
            inboxTracker.markResync()
            refreshInbox()
            refreshProgress()
            refreshThread()
            Task { await capabilities.refresh() }
        }
    }

    // MARK: - Task status inputs (spec §5)

    /// Which of `known` child sessions are busy, from the event store's
    /// per-session state. A child with no state is UNKNOWN — except once the box
    /// has restated its authoritative running set (`authoritative`), when a
    /// session absent from it is, by that set's own definition, not running.
    /// Without that, a background task started long ago (no job record left, no
    /// frame ever seen for its child) would read "running" for ever.
    ///
    /// That fallback is for children known ONLY from the canonical transcript.
    /// A child named by a live subagent frame (`liveSeen`) with no state yet is
    /// one that just started: the running set was restated before it existed, so
    /// its absence says nothing, and reading it idle made a freshly started
    /// background task resolve done and vanish.
    /// `nonisolated`: pure (value-in, value-out), so it is unit-testable.
    nonisolated static func childRunningSnapshot(
        known: Set<String>,
        states: [String: MantaSessionStreamState],
        authoritative: Bool,
        liveSeen: Set<String> = []
    ) -> [String: Bool] {
        var out: [String: Bool] = [:]
        for id in known {
            if let running = states[id]?.running {
                out[id] = running
            } else if authoritative, !liveSeen.contains(id) {
                out[id] = false
            }
        }
        return out
    }

    /// Recompute the busy map for the children this transcript names. When one
    /// that was busy has gone idle, its task row's result has just arrived in the
    /// parent transcript: refetch so the row flips to done promptly. Returns
    /// whether the map changed (the caller rebuilds if it has not already).
    @discardableResult
    private func updateChildRunning(_ states: [String: MantaSessionStreamState]) -> Bool {
        let known = transcriptChildIDs.union(liveChildIDs).union(earlierChildIDs)
        guard !known.isEmpty || !childRunning.isEmpty else { return false }
        let next = Self.childRunningSnapshot(
            known: known,
            states: states,
            authoritative: eventStore.runningSetSeq > 0,
            liveSeen: liveChildIDs
        )
        guard next != childRunning else { return false }
        let previous = childRunning
        childRunning = next
        if next.contains(where: { $0.value == false && previous[$0.key] == true }) {
            scheduleRefetch()
        }
        return true
    }

    /// Whether `id` is a child session this transcript names (a task row's status depends on it).
    private func tracksChild(_ id: String) -> Bool {
        transcriptChildIDs.contains(id) || liveChildIDs.contains(id) || earlierChildIDs.contains(id)
    }

    private func refreshChildRunning(_ states: [String: MantaSessionStreamState]) {
        if updateChildRunning(states) { rebuildBlocks() }
    }

    /// The session's jobs, for the task pills. True when a pill changed, so the transcript's rows may have too.
    func updateTaskJobs(_ jobs: [DelegateJob]) -> Bool {
        let facts = TaskPills.facts(jobs)
        guard facts != taskJobs else { return false }
        taskJobs = facts
        let before = rows
        remapEarlier()
        remap()
        return rows != before
    }

    /// The reply whose steps line has this id; nil for a run's id.
    func replySteps(id: String) -> ReplySteps? {
        for block in blocks.flattened {
            if case .replySteps(let reply) = block, reply.id == id { return reply }
        }
        return nil
    }

    /// Feed the background-job list in so a task row whose job record says
    /// running/paused reads as running (spec §5, rule 3), and so a `delegate`
    /// call reads as running while the job it started does. `byChild` is keyed by
    /// the job's child session id, `byID` by the job id. The chat screen owns the
    /// job list (it also drives the Background jobs sheet); the store only needs
    /// the statuses.
    func updateJobStatuses(byChild: [String: String], byID: [String: String]) {
        guard byChild != jobStatusByChild || byID != jobStatusByID else { return }
        // A job id the list did not hold can make an artifact this conversation's.
        let newJobs = !replyArtifacts.isEmpty && Set(byID.keys) != Set(jobStatusByID.keys)
        jobStatusByChild = byChild
        jobStatusByID = byID
        if newJobs { remap() } else { rebuildBlocks() }
    }

    /// The project's artifacts changed: place their cards again, in the live part and the earlier ones.
    /// True when the rows changed, so the transcript's rows may have too.
    func updateReplyArtifacts(_ rows: [ReadyArtifact]) -> Bool {
        guard rows != replyArtifacts else { return false }
        replyArtifacts = rows
        remapEarlier()
        remap()
        return true
    }

    private func updateLiveTurnTokens(sendingNewTurn: Bool) {
        let state = eventStore.sessionStates[sessionId]
        let tokens = sendingNewTurn ? 0 : WorkingLine.tokens(
            messages: messages, steps: state?.steps ?? [], startConnGen: state?.turnStartConnGen,
            readConnGen: transcriptConnGen,
            liveConnGen: eventStore.connectionState == .connected ? eventStore.connGen : nil, older: &preTurnSteps)
        if liveTurnTokens != tokens { liveTurnTokens = tokens }
    }

    // MARK: - Activity + todo card

    /// The run with this id — the live trailing run (drawn by the working line)
    /// or one of the transcript's rows. nil when the transcript no longer
    /// holds it.
    func activityRun(id: String) -> ToolRun? {
        if let trailingRun, trailingRun.id == id { return trailingRun }
        // A run folded inside a background row (its reply) is still a run of this transcript.
        for block in blocks.flattened {
            if case .activity(let run) = block, run.id == id { return run }
            if case .replySteps(let reply) = block, let run = reply.runs.first(where: { $0.id == id }) { return run }
        }
        return nil
    }

    /// Expand / collapse the todo card. The choice outlives this store (see
    /// `TodoCardExpansion`) and is not reset by running/idle.
    func toggleTodos() {
        todosExpanded.toggle()
        TodoCardExpansion.shared.set(todosExpanded, for: sessionId)
        rebuildBlocks()
    }

    // MARK: - Block assembly

    /// The rendered transcript = canonical blocks + the live in-progress prose
    /// tail (the streaming assistant text, §8). Keeping them separate makes the
    /// scroll `defaultScrollAnchor(.bottom)` cheap: only the tail mutates
    /// between turn boundaries.
    ///
    /// The two sources must never hold the same prose at once — that is a
    /// visible duplicate, not a harmless overlap. The tail is emptied by the
    /// retirement step in `fetchTranscript`; nothing else may append to it.
    private func rebuildBlocks() {
        // Task rows resolve their status against what is known RIGHT NOW (the
        // child session's busy state, the job list) — not at fetch time — so a
        // finished subagent flips to done without a refetch (spec §5).
        let taskContext = TaskStatusContext(
            childRunning: childRunning, jobStatus: jobStatusByChild, jobStatusByID: jobStatusByID)
        let resolved = ChatTranscriptMapper.resolvingTaskStatuses(transcript, context: taskContext)

        // The live turn, laid over the canonical blocks in the box's OWN order (tool, prose, tool…): the ledger the box keeps
        // names every run, text part and reasoning part as it happens. A run that is already (partly) canonical is
        // upserted into its canonical row; the rest are appended. While the turn runs, the run at the very tail is withheld
        // from the rows: the working line draws it.
        let streamState = eventStore.sessionStates[sessionId]
        let liveRuns = streamState?.liveRuns ?? TranscriptLiveRunsState()
        let showReasoning = TranscriptDisplayOptions.showDetails
        // Run lines only ever move FORWARD: their summaries come from the revision-merged run values.
        let withRuns = ChatTranscriptMapper.applyingRunViews(resolved, runs: liveRuns.store.runs, showReasoning: showReasoning)
        var tails: [String: String] = [:]
        for (idx, tool) in streamState?.tools ?? [:] where !tool.tail.isEmpty { tails[idx] = tool.tail }
        // A prompt still being SENT is a new turn that has not been acknowledged: the previous turn's ledger is not the live
        // turn's, so its last run must not be taken for the working line's.
        let sendingNewTurn = pendingPrompts.contains { $0.state == .sending && !$0.isBusySend }
        let tail = ChatTranscriptMapper.liveTail(
            layout: liveRuns.layout,
            runs: liveRuns.store.runs,
            parts: liveRuns.parts,
            closed: liveRuns.closed,
            chunks: streamState?.chunks ?? [],
            tails: tails,
            subagents: subagents,
            taskContext: taskContext,
            showReasoning: showReasoning,
            canonical: withRuns,
            running: running && !sendingNewTurn
        )
        // Live media (images the model showed) draws after the settled transcript and before the live blocks (WS01 M-01-2).
        // Same `presentedMessages` as the mapper call, so a media owner is never drawn twice.
        let mediaTail = ChatTranscriptMapper.liveMediaTail(
            messages: presentedMessages,
            live: TranscriptMediaStore.shared.entries(for: sessionId),
            isLiveWindow: presentedMessages.last?.info.id == messages.last?.info.id
        )
        // The "Handoff" row of a live part that starts without a marked message, under the earlier parts.
        var opening: [TranscriptBlock] = []
        if thread?.needsPlainRow(sessionId: sessionId, messages: messages,
                                 complete: liveComplete && presentedMessages.count == messages.count) == true {
            opening = [.handoffRow(TranscriptHandoffRow(sessionId: sessionId, text: nil))]
        }
        let earlier = ChatTranscriptMapper.resolvingTaskStatuses(earlierBlocks, context: taskContext)
        // Tool runs are told by one line per finished reply, never drawn on their own (ReplySteps.swift).
        let collapsed = ReplySteps.collapse(
            earlier + opening + tail.canonical + mediaTail + tail.blocks,
            running: running && !sendingNewTurn, make: replyStepsCache.steps(for:))
        let liveTranscript = hidesBriefs ? ChatTranscriptMapper.withoutBriefs(collapsed) : collapsed
        // @Published fires on EVERY assignment, and this runs on every stream
        // frame: only publish a real change so the working line is not re-drawn
        // for nothing.
        if trailingRun != tail.trailing { trailingRun = tail.trailing }
        updateLiveTurnTokens(sendingNewTurn: sendingNewTurn)
        let ran = !sendingNewTurn
            && WorkingLine.hasRunCommands(messages: messages, liveCallMessageIDs: liveRuns.parts.map(\.messageID))
        if turnRan != ran { turnRan = ran }

        // The todo card: the LAST row of the transcript (after the queued
        // prompts), present at most once.
        let todoItems = TodoCardLogic.select(live: todos, transcript: transcriptTodos, dismissed: todosDismissed)
        let todoContent = todoItems.map { TodoCardContent(items: $0, expanded: todosExpanded) }

        let withAsks = ChatTranscriptMapper.applyingAsks(
            liveTranscript, messages: earlierMessages + presentedMessages, asks: asks)

        // Terminal state of the current turn, MOVED out of the pinned area into
        // the transcript, at the end of the turn it belongs to: session errors
        // and truncations scroll WITH their turn rather than hovering over the
        // composer. The blocking cards (permission / plan / question) join the
        // tail here too, in the agreed fixed order — notices first, then
        // permission, plan-exit, generic question, the queued prompts, and the
        // todo card last. See `trailingBlocks` for the pinned order.
        // A reconnectable error is shown PINNED (one actionable copy), not here.
        let errorText = sessionError.flatMap { $0.display?.reconnect == nil ? $0.shownText : nil }
        let trailing = Self.trailingBlocks(
            sessionErrorText: errorText,
            truncation: truncation,
            running: running,
            permission: newestPermission,
            planExitQuestion: newestPlanQuestion,
            question: drawnQuestion,
            pendingPrompts: pendingPrompts,
            // A background job's read-only chat has nothing to hand off from.
            handoff: mutationPolicy == .readOnlyJob ? nil : handoffRow,
            todos: todoContent,
            footerTruncationIDs: ChatTranscriptMapper.footerTruncationMessageIDs(liveTranscript)
        )

        // Every block's row id is deterministic and shared with its canonical twin (a live prose block is `p<partID>`,
        // a run `run-<id>`), so the handover at the turn boundary updates rows in place — no swap.
        // Republished only when it changed: a frame that moved nothing the transcript draws (a context or todo
        // update, a repeated state) must not hand the list an identical snapshot to diff.
        let newBlocks = withAsks.blocks + trailing
        if blocks != newBlocks { blocks = newBlocks }
        var newRows = uniqueTranscriptRows(withAsks.blocks) + uniqueTranscriptRows(trailing)
        for (index, links) in withAsks.links { newRows[index].links = links }
        if rows != newRows {
            let reshaped = !running && !rows.isEmpty && rows.map(\.id) != newRows.map(\.id)
            rows = newRows
            if reshaped { changedAboveEnd += 1 }
        }
    }

    /// Build the transcript-TAIL block array in the ONE fixed order: system
    /// notices (session error, then truncation), the blocking cards (permission
    /// → plan-exit → generic question), the queued prompts — they represent what
    /// happens next — and finally the todo card, the very last row. Pure and
    /// unit-tested so the ordering cannot drift between the two rebuild
    /// branches (BET-1214).
    /// `nonisolated`: pure (value-in, value-out, no main-actor state), so it is
    /// directly unit-testable from a nonisolated XCTest body.
    nonisolated static func trailingBlocks(
        sessionErrorText: String?,
        truncation: StreamTruncationPayload?,
        running: Bool,
        permission: PermissionRequest?,
        planExitQuestion: QuestionRequest?,
        question: QuestionRequest?,
        pendingPrompts: [PendingPrompt],
        handoff: HandoffThreadState? = nil,
        todos: TodoCardContent? = nil,
        footerTruncationIDs: Set<String> = []
    ) -> [TranscriptBlock] {
        var trailing: [TranscriptBlock] = []
        if let text = sessionErrorText {
            trailing.append(.notice(text, .error))
        }
        // The warning is dropped only when a rendered turn footer already shows it
        // for that message (WS01 M-01-4): a truncation with no footer keeps its
        // standalone notice, so a warning is never both duplicated and never lost.
        if let trunc = truncation, !running,
           !(trunc.messageID.map { footerTruncationIDs.contains($0) } ?? false) {
            trailing.append(.notice(trunc.label ?? "Response truncated", .warn))
        }
        if let permission {
            trailing.append(.permission(permission))
        }
        if let planQ = planExitQuestion {
            trailing.append(.planExit(planQ))
        }
        if let question {
            trailing.append(.question(question))
        }
        // Prompts accepted mid-turn render as dim ghost bubbles at the very
        // tail — where they will actually land once the current turn finishes.
        trailing.append(contentsOf: pendingPrompts.map { .queuedPrompt($0) })
        // The handoff row closes the thread: what happens to the conversation next.
        if let handoff {
            trailing.append(.handoff(handoff))
        }
        // The todo card is the LAST row of the transcript, after everything that
        // represents "what happens next" (spec §6).
        if let todos {
            trailing.append(.todos(todos))
        }
        return trailing
    }

    // MARK: - Refetch

    private func scheduleRefetch() {
        Task { await refetch() }
    }

    func refetch() async {
        await fetchTranscript(isFirstLoad: false)
        if !isReadOnly { await refreshPermissions() }
    }

    /// The ONE place a transcript is fetched. Serialised: a trigger that
    /// arrives while a fetch is running sets `fetchPending` instead of starting
    /// a second identical request, and the in-flight one re-runs once when it
    /// finishes so nothing is missed.
    ///
    /// An EMPTY transcript is not a failure — a session you just cleared
    /// legitimately has no messages, and reporting that as "couldn't reach your
    /// box" was wrong. Only a thrown error is. The fetch is also bounded: an
    /// unreachable box can hang a request for the URLSession default (a minute
    /// or more), leaving the screen on its skeleton with no way out.
    private func fetchTranscript(isFirstLoad: Bool) async {
        transcriptFetchCount += 1
        if fetchInFlight {
            fetchPending = true
            return
        }
        fetchInFlight = true
        defer { fetchInFlight = false }
        let openedAs = sessionId

        repeat {
            fetchPending = false
            refreshing = true
            let sid = sessionId
            let limit = messageLimit
            var failed = false
            var messages: [OpencodeMessage] = []
            var issuedConnGen = eventStore.connGen
            do {
                // Slim while "show reasoning & full output" is off; a FULL fetch while
                // it is on, because the slim one drops the reasoning parts
                // (WS01 M-01-7 / D22).
                let slim = TranscriptDisplayOptions.fetchSlim
                // `view: true` only on a box that has it: an older box ignores the option, but not asking keeps the
                // request byte-identical to what it has always been.
                let wantsView = capabilities.has(.transcriptView) == true
                // The connection generation this request is ISSUED under: an answer that outlives a reconnect must not
                // become run state (the box may have restarted with a new epoch).
                issuedConnGen = eventStore.connGen
                messages = try await Self.withTimeout(seconds: 12) {
                    try await self.api.messages(sessionId: sid, limit: limit, slim: slim, view: wantsView)
                }
            } catch {
                failed = true
            }
            let loaded = messages
            let didFail = failed
            let issued = issuedConnGen
            // The conversation moved on while this was in flight: the answer is about the earlier session.
            if sid != sessionId {
                fetchPending = true
                continue
            }
            await MainActor.run {
                let isFirstLoad = isFirstLoad && sid == openedAs
                if isFirstLoad { loadFailed = didFail }
                refreshing = false
                // A jump to a message that could not even be fetched.
                if didFail, case .locating(_, let token) = focusPhase {
                    failFocus(.fetchFailed(token: token), clear: false)
                }
                // A full page back means the window is a view onto more
                // history. A short page means we are looking at all of it. A
                // failed fetch says nothing either way — leave it alone.
                // With earlier parts above, the live part must stay whole or messages would drop out of the middle.
                if !didFail, loaded.count >= limit, thread?.shown.isEmpty == false {
                    messageLimit = limit + Self.earlierMessageStep
                    fetchPending = true
                    return
                }
                if !didFail { windowHasEarlier = loaded.count >= limit; liveFetched = true; publishHasEarlier() }
                if !didFail || isFirstLoad {
                    // BET-1125 — never let a racing EMPTY refetch clobber a
                    // just-hydrated transcript (the blank-chat-on-open bug). A
                    // pre-existing session's FIRST load hydrates its history
                    // (e.g. 6 rows); a ~1.4s-later refetch — from a connection
                    // sink or stream turn-boundary edge — can transiently return
                    // no tail, and overwriting with `[]` wiped the screen to
                    // blank. A NEWLY CREATED / CLEARED session is always a
                    // fresh store whose FIRST load returns empty, and that empty
                    // IS authoritative (transcript is still empty, or
                    // `isFirstLoad` is true) — so a populated `transcript` only
                    // ever reaches here when real history must be kept. A genuine
                    // clear never rebuilds against old data: it swaps the session
                    // id and rebuilds the store (ChatScreen.clearSession).
                    if loaded.isEmpty, !transcript.isEmpty, !isFirstLoad {
                        return
                    }
                    // Root cause of the blank-chat-on-open clobber (BET-1105 /
                    // BET-1125 follow-up): the local `var messages` in this
                    // function SHADOWED the `@Published messages` property, so
                    // `self.messages` was never populated here. `refreshVoiceNotes`
                    // reads `self.messages` and remaps `transcript` from it, so
                    // with the property empty it mapped 0 blocks and wiped a
                    // just-hydrated transcript to blank. Assign to the PROPERTY
                    // (self.messages), not the shadowed local.
                    self.messages = loaded
                    if !didFail { transcriptConnGen = issued }
                    // The run views this answer carries join the run values by revision (WS11 D11) BEFORE the transcript is
                    // mapped; an answer that carries a membership a canonical rebuild has retired asks for one more read.
                    if !didFail {
                        let stale = eventStore.ingestRunViews(sessionId: sessionId, messages: loaded, issuedConnGen: issued)
                        if stale, !staleMembershipRefetched {
                            staleMembershipRefetched = true
                            scheduleRefetch()
                        } else if !stale {
                            staleMembershipRefetched = false
                        }
                    }
                    // Re-locate the focused message BY ID on every fetch (F10): a
                    // message appended since the lookup, or a turn-boundary
                    // refetch, can never shift it.
                    if !didFail { planFocus(limit: limit) }
                    recomputePresented()
                    // A sent-while-running message whose id is now in the
                    // transcript was received after all: its "may have been
                    // sent" row has nothing left to say.
                    settlePendingPrompts()
                    // Everything the todo card and the task rows derive from the
                    // raw transcript is recomputed HERE, once per fetch, rather
                    // than on every stream frame.
                    transcriptTodos = TodoCardLogic.fromTranscript(loaded)
                    transcriptChildIDs = TaskStatusResolver.childSessionIDs(in: loaded)
                    updateChildRunning(eventStore.sessionStates)
                    voiceNoteMap = ChatTranscriptMapper.buildVoiceNoteMap(messages: loaded, notes: voiceNotes)
                    transcript = ChatTranscriptMapper.blocks(
                        from: presentedMessages, voiceNotes: voiceNotes, widgets: widgets, options: mapOptions())
                    refreshBackgroundNamesIfNeeded()
                    // The transcript now carries these messages, so any live
                    // copy of them is a duplicate — retire it BEFORE rebuilding
                    // or the finished answer renders twice, once from each
                    // source (BET-655). Read the pruned text back synchronously:
                    // the event-store sink lands on a later run-loop turn, too
                    // late for the rebuild happening right here.
                    //
                    // Cover ONLY completed messages: a chunk may be retired only
                    // once its message is COMPLETE, because ChatTranscriptMapper
                    // skips an assistant message that is still in flight
                    // (`time.completed == nil`). opencode:messages returns the
                    // in-flight message with no `time.completed`, so naming it
                    // here would delete the only copy of the running turn's text
                    // — the transcript refuses to draw it — leaving the screen
                    // silent until the turn finishes.
                    if !didFail {
                        eventStore.retireCoveredStreamText(
                            sessionId: sessionId,
                            covered: Set(loaded.filter { $0.info.time?.completed != nil }.map(\.info.id))
                        )
                        let liveText = eventStore.sessionStates[sessionId]?.liveText ?? ""
                        if inProgressText != liveText { inProgressText = liveText }
                    }
                    rebuildBlocks()
                    // A finished turn whose every live block the transcript now draws: the ledger's layout and calls are
                    // forgotten (the run values stay).
                    if !didFail, !running,
                       ChatTranscriptMapper.coversLayout(
                           canonical: transcript,
                           layout: eventStore.sessionStates[sessionId]?.liveRuns.layout ?? [],
                           showReasoning: TranscriptDisplayOptions.showDetails,
                           parts: eventStore.sessionStates[sessionId]?.liveRuns.parts ?? []
                       ) {
                        eventStore.clearLiveRunLayout(sessionId: sessionId)
                        rebuildBlocks()
                    }
                    resolveFocusHighlight()
                    openEarlierPartIfShort()
                }
            }
        } while fetchPending
    }

    // MARK: - Permissions (S1a answerable)

    /// Seed + resync only — live updates arrive on the interpreted stream;
    /// the 2.5s poll is gone.
    func refreshPermissions() async {
        let sid = sessionId
        let perms = (try? await api.permissions(sessionId: sid)) ?? []
        await MainActor.run {
            guard sid == sessionId else { return }
            permissions = perms
        }
    }

    // MARK: - Voice notes (BET-1029)

    /// Fetch this session's voice-note metadata, re-forge the message→note map
    /// and re-render the transcript so the dictation attachments appear. Called
    /// on session load and after a send (a dictated note's player bubble only
    /// exists once its matching user message does).
    func refreshVoiceNotes() async {
        let sid = sessionId
        let notes = (try? await api.voiceNotes(sessionId: sid)) ?? []
        await MainActor.run {
            guard sid == sessionId else { return }
            let remapped = ChatTranscriptMapper.blocks(
                from: presentedMessages, voiceNotes: notes, widgets: widgets, options: mapOptions())
            voiceNotes = notes
            voiceNoteMap = ChatTranscriptMapper.buildVoiceNoteMap(messages: messages, notes: notes)
            // Defensive, mirrors BET-1125's fetch guard: never let a voice-notes
            // refresh replace an already-populated transcript with an empty
            // remap. A session that has voice-note metadata but (transiently)
            // no mapped messages must not blank the chat. The primary fix for
            // the blank-on-open clobber is the `self.messages = loaded` shadow
            // fix in `fetchTranscript`; this guard keeps `refreshVoiceNotes`
            // from ever being a second clobber path.
            if !(remapped.isEmpty && !transcript.isEmpty) {
                transcript = remapped
            }
            rebuildBlocks()
        }
    }

    // MARK: - Widgets (BET-1326)

    /// Fold the box-wide store's announced widgets for THIS session into the
    /// transcript as `.file(.widget(...))` blocks. Called when the store's
    /// widgets change; the same no-blank-clobber guard as voice notes.
    func refreshWidgets() {
        let sessionWidgets = widgetLiveStore?.widgets.values.filter { $0.sessionId == sessionId } ?? []
        guard sessionWidgets != widgets else { return }
        widgets = sessionWidgets
        let remapped = ChatTranscriptMapper.blocks(
            from: presentedMessages, voiceNotes: voiceNotes, widgets: widgets, options: mapOptions())
        if !(remapped.isEmpty && !transcript.isEmpty) {
            transcript = remapped
        }
        rebuildBlocks()
    }

    // MARK: - Answers (wire from the phone, S1a)

    func replyPermission(_ request: PermissionRequest, reply: PermissionReply) {
        guard requireMutation() else { return }
        Task {
            try? await api.permissionReply(requestId: request.id, reply: reply, sessionId: sessionId)
            await refreshPermissions()
            await AppIconNumber.refresh(client: api)
        }
    }

    func replyQuestion(_ request: QuestionRequest, answers: [[String]]) {
        guard requireMutation() else { return }
        // opencode's /question/{id}/reply|reject accept ONLY the `que_…`
        // requestId — NOT the stable card id (a tool callID). Sending the card
        // id makes the box return HTTP 400 and the question never clears, so
        // the blocked turn stays blocked and the session looks dead to the
        // user. A transcript-recovered question has no requestId and is
        // unanswerable — drop the card locally rather than erroring.
        guard let requestId = request.requestId else {
            questions.removeAll { $0.id == request.id }
            return
        }
        // Drop the card optimistically and tombstone its id so the incoming
        // stream can't flash it back before the box catches up; restore both
        // on failure so a real send error doesn't silently leave the question
        // gone while the box stays blocked on it ("can't send messages").
        questions.removeAll { $0.id == request.id }
        locallyAnsweredQuestionIDs.insert(request.id)
        let sid = sessionId
        Task {
            do {
                try await api.questionReply(requestId: requestId, answers: answers, sessionId: sid)
                await AppIconNumber.refresh(client: api)
            } catch {
                guard sid == sessionId else { return }
                locallyAnsweredQuestionIDs.remove(request.id)
                if !questions.contains(where: { $0.id == request.id }) {
                    questions.append(request)
                }
            }
        }
    }

    func rejectQuestion(_ request: QuestionRequest) {
        guard requireMutation() else { return }
        guard let requestId = request.requestId else {
            questions.removeAll { $0.id == request.id }
            return
        }
        questions.removeAll { $0.id == request.id }
        locallyAnsweredQuestionIDs.insert(request.id)
        let sid = sessionId
        Task {
            do {
                try await api.questionReject(requestId: requestId, sessionId: sid)
                await AppIconNumber.refresh(client: api)
            } catch {
                guard sid == sessionId else { return }
                locallyAnsweredQuestionIDs.remove(request.id)
                if !questions.contains(where: { $0.id == request.id }) {
                    questions.append(request)
                }
            }
        }
    }

    // MARK: - Plan card (BET-1026)

    /// The plan card's "Build here": answer the plan_exit question "Yes" (so
    /// opencode switches to the build agent), then re-send the plan text
    /// OURSELVES with the BUILD model and no agent.
    ///
    /// The re-send is necessary, not a convenience: opencode's own "yes" would
    /// stamp the injected build turn with the last user message's — i.e. the
    /// PLANNING — model. Re-sending explicitly with `buildModel` (nil = let
    /// opencode pick) is what makes the follow-up turn run on the build model.
    /// Ported from `ChatPanel.tsx` `buildHere` (lines 2505-2529): the caller
    /// has already flipped the local plan state off (through the model store,
    /// which re-reads the build model), so `buildModel` is the session's build
    /// model.
    func buildHere(question: QuestionRequest, planText: String, buildModel: SendPromptInput.Model?) {
        if refusedWhilePaused() { return }
        guard requireMutation() else { return }
        replyQuestion(question, answers: [["Yes"]])
        Task {
            await send(text: planText, attachments: [], model: buildModel, agent: nil)
        }
    }

    /// The plan card's "Keep planning": answer the plan_exit question "No"
    /// (which REJECTS plan_exit, leaving plan mode on by design). If the user
    /// asked for a change, hand that back to the plan agent so it refines the
    /// plan (still in plan mode — no edits). Ported from `ChatPanel.tsx`
    /// `keepPlanning` (lines 2531-2548).
    func keepPlanning(question: QuestionRequest, feedback: String) {
        guard requireMutation() else { return }
        replyQuestion(question, answers: [["No"]])
        let trimmed = feedback.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            Task {
                await send(text: trimmed, attachments: [], model: nil, agent: "plan")
            }
        }
    }

    // MARK: - Composer (S5 / BET-597)

    /// Send a prompt for this session. `text` needs no trimming here (the
    /// composer trims); attachments + model are optional and flow through the
    /// unchanged `opencode:prompt` surface.
    ///
    /// The prompt first enters the durable outbox as a `.waiting` row, then is
    /// delivered immediately if the session is idle (or picked up by the idle
    /// drain if a turn is running). Failure is surfaced by the pending row in
    /// the transcript with its own tap-to-retry — never retried automatically.
    func send(text: String, attachments: [SendPromptInput.Attachment], model: SendPromptInput.Model?, mentions: [SendPromptInput.Mention]? = nil, agent: String? = nil) async {
        // A read-only job takes no messages; while the box has not said who owns
        // this session the message is held (it goes out when the answer is
        // "ordinary", and fails with the reason when it is a job).
        if case .refuse(let reason) = gate(.send) {
            actionHint = reason
            return
        }
        // Sending leaves a jump to an older message: the new turn lands at the tail.
        clearFocus()
        dismissFinishedTodos()
        let prompt = PendingPrompt(
            id: UUID().uuidString,
            sessionId: sessionId,
            text: text,
            attachments: attachments,
            model: model,
            mentions: mentions,
            agent: agent,
            state: .waiting,
            messageID: PendingPrompt.mintMessageID()
        )
        pendingPrompts = PendingPromptStore.upsert(prompt, into: pendingPrompts)
        persistPending()
        // A send while the turn runs must not reach opencode through THIS path —
        // it would abort the in-flight turn implicitly. The idle drain picks it
        // up. (The composer's own sends use `sendOrSteer`, which joins the
        // running turn through the inbox instead; this hold-until-idle path is
        // for the callers that need the picker's model / agent applied — a
        // steered message never switches them.)
        if running { return }
        if mutationPolicy != .allowed {
            rebuildBlocks()   // the held row shows in the transcript tail
            return
        }
        await deliver(prompt)
    }

    /// The composer's send. Idle → the ordinary send. While a turn runs →
    /// `sendWhileRunning`, which delivers the message into V2's inbox at once.
    /// Decided here, on the main actor, rather than by the caller: the turn can
    /// end between a tap and this call, and a message must never be routed by a
    /// stale `running`.
    func sendOrSteer(
        text: String,
        attachments: [SendPromptInput.Attachment],
        model: SendPromptInput.Model?,
        mentions: [SendPromptInput.Mention]? = nil,
        agent: String? = nil,
        delivery: InboxDelivery = .steer
    ) async {
        switch gate(.send) {
        case .refuse(let reason):
            actionHint = reason
            return
        case .hold:
            // Not yet known to be an ordinary session: hold it (never delivered).
            await send(text: text, attachments: attachments, model: model, mentions: mentions, agent: agent)
            return
        case .run:
            break
        }
        if running || handingOff {
            await sendWhileRunning(text: text, attachments: attachments, model: model,
                                   mentions: mentions, agent: agent, delivery: delivery)
        } else {
            await send(text: text, attachments: attachments, model: model, mentions: mentions, agent: agent)
        }
    }

    /// A finished checklist is dismissed by the user's next prompt, like the
    /// desktop: it stays hidden until the list changes.
    private func dismissFinishedTodos() {
        if let items = TodoCardLogic.select(live: todos, transcript: transcriptTodos, dismissed: nil),
           TodoCardLogic.allTerminal(items) {
            todosDismissed = items
            rebuildBlocks()
        }
    }

    /// Send a message into the turn that is already running — "Now" (`steer`,
    /// read at the agent's next step) or "After this turn" (`queue`).
    ///
    /// A SEPARATE path from `deliver` on purpose: `deliver` starts a turn (it
    /// resets the completion latch, mints a new streaming tail and rolls
    /// `running` back on failure) — all wrong for a turn that is already
    /// running. This one never touches `running`, the tail or the completion
    /// state.
    ///
    /// The message carries a client-minted id, kept on its outbox row and reused
    /// on every retry (V2 treats a repeated id as idempotent), so a retry after
    /// an uncertain failure cannot enqueue it twice. The outbox row exists only
    /// until the box answers: success removes it (the pending card takes over),
    /// a definite refusal marks it failed with the reason, and an uncertain
    /// failure marks it "may have been sent" — which clears itself if the id
    /// turns up in the pending list or the transcript.
    ///
    /// The model / agent are not sent: V2 never applies them to a message
    /// joining a running turn. The row keeps them so a retry made after the
    /// turn has ended goes out as an ordinary send with them applied.
    func sendWhileRunning(
        text: String,
        attachments: [SendPromptInput.Attachment],
        model: SendPromptInput.Model?,
        mentions: [SendPromptInput.Mention]? = nil,
        agent: String? = nil,
        delivery: InboxDelivery
    ) async {
        switch gate(.send) {
        case .refuse(let reason):
            actionHint = reason
            return
        case .hold:
            await send(text: text, attachments: attachments, model: model, mentions: mentions, agent: agent)
            return
        case .run:
            break
        }
        dismissFinishedTodos()
        let prompt = PendingPrompt(
            id: UUID().uuidString,
            sessionId: sessionId,
            text: text,
            attachments: attachments,
            model: model,
            mentions: mentions,
            agent: agent,
            state: .sending,
            messageID: PendingPrompt.mintMessageID(),
            delivery: delivery == .steer ? InboxDelivery.steer.wire : InboxDelivery.queue.wire
        )
        pendingPrompts = PendingPromptStore.upsert(prompt, into: pendingPrompts)
        persistPending()
        rebuildBlocks()
        await postWhileRunning(prompt)
    }

    /// POST one busy-send row and record the verdict on it.
    private func postWhileRunning(_ prompt: PendingPrompt) async {
        update(prompt.id) { $0.state = .sending; $0.failureReason = nil }
        do {
            _ = try await withBackgroundAssertion("send-prompt") {
                try await api.sendPrompt(SendPromptInput(
                    sessionId: prompt.postSessionId(current: sessionId),
                    text: prompt.text,
                    attachments: prompt.attachments.isEmpty ? nil : prompt.attachments,
                    mentions: prompt.mentions,
                    messageID: prompt.messageID,
                    delivery: prompt.delivery,
                    resend: prompt.resend
                ))
            }
            // In the box's inbox now: the pending card (from the `inbox` frame)
            // is what shows it from here on.
            remove(prompt.id)
            Task { await refreshVoiceNotes() }
        } catch {
            switch BusySendClassifier.classify(error) {
            case .delivered:
                remove(prompt.id)
            case .refused(let reason):
                update(prompt.id) { $0.state = .failed; $0.failureReason = reason }
            case .uncertain:
                update(prompt.id) { $0.state = .uncertain; $0.failureReason = nil }
                // It may have landed: ask the box, so the row clears itself if so.
                refreshInbox()
            }
        }
        rebuildBlocks()
    }

    // MARK: - Pending messages (the box's inbox)

    private func handleInboxFrame(_ frame: InboxFrameEvent) {
        // Delivered on a later turn of the main queue: the conversation may have moved on since it was filtered.
        guard frame.sessionId == sessionId else { return }
        if inboxTracker.offerFrame(frame.payload, retired: &InboxRetiredEpochs.shared.epochs) {
            applyInbox()
        }
    }

    /// Re-read the pending list (`opencode:inbox`) under the same acceptance
    /// rule as a pushed frame. Seeds a session on open and re-seeds it after a
    /// reconnect. Not a user action: a failure here is recovered by the next
    /// frame or resync, and is logged rather than shown.
    func refreshInbox() {
        guard !isReadOnly else { return }
        let stamp = inboxTracker.beginRequest()
        let sid = sessionId
        Task {
            do {
                let snapshot = try await api.inbox(sessionId: sid)
                guard sid == sessionId else { return }
                if inboxTracker.offerResponse(stamp: stamp, snapshot: snapshot, retired: &InboxRetiredEpochs.shared.epochs) {
                    applyInbox()
                }
            } catch {
                NSLog("[inbox] couldn't read the pending messages for %@: %@", sessionId, String(describing: error))
            }
        }
    }

    private func applyInbox() {
        inboxItems = inboxTracker.shown?.items ?? []
        settlePendingPrompts()
    }

    /// Drop the outbox rows the box has since shown to hold (inbox) or contain
    /// (transcript) — see `PendingPromptStore.settling`.
    private func settlePendingPrompts() {
        var seen = Set(inboxItems.map(\.id))
        seen.formUnion(messages.map(\.info.id))
        let settled = PendingPromptStore.settling(pendingPrompts, seenIDs: seen)
        guard settled.count != pendingPrompts.count else { return }
        pendingPrompts = settled
        persistPending()
        rebuildBlocks()
    }

    /// Send now (`steer`) / Wait (`queue`) on a pending message (N1). The box words
    /// every outcome: `error` / `notice` show as the hint; a plain `changed` is
    /// confirmed by the next `inbox` frame. An older box (no `chat-cards-1`) can
    /// answer `unknown` with no sentence at all, so every inbox action is gated on
    /// the capability instead of guessing — the card shows its controls disabled.
    func setInboxDelivery(id: String, to delivery: InboxDelivery) {
        if refusedWhilePaused() { return }
        guard !isReadOnly, requireMutation(), inboxActionsAvailable,
              inboxBusyIDs.insert(id).inserted else { return }
        Task {
            defer { inboxBusyIDs.remove(id) }
            do {
                let result = try await api.inboxSetDelivery(sessionId: sessionId, id: id, delivery: delivery)
                if let message = result.error ?? result.notice {
                    actionHint = message
                    refreshInbox()
                }
            } catch {
                actionHint = InboxActionReport.setDeliveryFailed
            }
        }
    }

    /// × on a pending message (K4). Same reporting and gating as `setInboxDelivery`.
    func cancelInboxItem(id: String) {
        guard !isReadOnly, requireMutation(), inboxActionsAvailable,
              inboxBusyIDs.insert(id).inserted else { return }
        Task {
            defer { inboxBusyIDs.remove(id) }
            do {
                let result = try await api.inboxCancel(sessionId: sessionId, id: id)
                if let message = result.error ?? result.notice {
                    actionHint = message
                    refreshInbox()
                }
            } catch {
                actionHint = InboxActionReport.cancelFailed
            }
        }
    }

    /// "Edit last": cancel the NEWEST pending message that has no action in flight
    /// and give back its text — the box decides whether it may be restored (only a
    /// confirmed cancel is). Returns nil when there is nothing to restore; every
    /// refusal / failure has already been reported through `actionHint`.
    func editLastInboxItem() async -> String? {
        if refusedWhilePaused() { return nil }
        guard !isReadOnly, requireMutation(), inboxActionsAvailable,
              let item = ChatCardEditLast.pick(items: inboxItems, busy: inboxBusyIDs),
              inboxBusyIDs.insert(item.id).inserted else { return nil }
        defer { inboxBusyIDs.remove(item.id) }
        do {
            let result = try await api.inboxCancelReported(sessionId: sessionId, id: item.id, restore: true)
            if let message = result.error ?? result.notice {
                actionHint = message
                refreshInbox()
            }
            return result.restoreText
        } catch {
            actionHint = InboxActionReport.cancelFailed
            return nil
        }
    }

    /// Run `work` inside a background-task assertion so an in-flight send is not
    /// frozen the instant the app is backgrounded. The assertion is ALWAYS ended,
    /// including on the expiration handler — an unbalanced one is a watchdog kill.
    private func withBackgroundAssertion<T>(_ name: String, _ work: () async throws -> T) async rethrows -> T {
        var id: UIBackgroundTaskIdentifier = .invalid
        id = UIApplication.shared.beginBackgroundTask(withName: name) {
            if id != .invalid { UIApplication.shared.endBackgroundTask(id); id = .invalid }
        }
        defer { if id != .invalid { UIApplication.shared.endBackgroundTask(id); id = .invalid } }
        return try await work()
    }

    /// POST one pending prompt now. Keyed on the prompt's stable id (minted
    /// once at submit and reused across a retry), so the row's identity never
    /// changes across `waiting → sending → failed → waiting` — TiledView
    /// updates it in place instead of remove+insert.
    private func deliver(_ prompt: PendingPrompt) async {
        mark(prompt, .sending)
        guard pendingPrompts.contains(where: { $0.id == prompt.id }) else { return }
        let sid = prompt.postSessionId(current: sessionId)
        // A resend naming an earlier part of the conversation may find the
        // message there and start nothing here: the box's frames say what runs.
        let ownsTurn = sid == sessionId
        // Set up the optimistic turn state `send()` used to set inline. A user
        // submit is a genuinely new turn: re-arm the one-per-turn completion
        // latch, mint the streaming tail's stable id, and assume the turn is
        // running until the box confirms (the running frame, then the canonical
        // refetch of the real user message, land within a second).
        if ownsTurn {
            running = true
            optimisticRunning = true
            turnComplete = false
            completionArmed = true
            sessionError = nil
            if runningSince == nil {
                runningSince = Date()
                streamingTailID = "live-\(sessionId)-\(UUID().uuidString)"
            }
        }
        do {
            let held = try await withBackgroundAssertion("send-prompt") {
                try await api.sendPrompt(SendPromptInput(
                    sessionId: sid,
                    text: prompt.text,
                    model: prompt.model,
                    attachments: prompt.attachments.isEmpty ? nil : prompt.attachments,
                    mentions: prompt.mentions,
                    agent: prompt.agent,
                    messageID: prompt.messageID,
                    resend: prompt.resend
                ))
            }
            // Success: nothing is outstanding any more. Drop the pending row;
            // the canonical refetch already carries the real user message.
            remove(prompt.id)
            if !ownsTurn { scheduleRefetch() }
            // Held for after a handoff: no turn started. The pending card shows it from here on.
            if held {
                if ownsTurn, sid == sessionId, optimisticRunning {
                    rollBackOptimisticTurn()
                    runningSince = nil
                }
                rebuildBlocks()
                refreshInbox()
                drainPendingPromptIfIdle()
            }
            // A dictated note's user message now exists on the box; refetch the
            // notes so its player bubble attaches under it (BET-1029).
            Task { await refreshVoiceNotes() }
        } catch {
            // Its id turned up while the POST was in flight: it arrived, and
            // the row has already settled.
            guard pendingPrompts.contains(where: { $0.id == prompt.id }) else { return }
            // Surface the failure instead of swallowing it: stop the running
            // state and clear the optimistic tail so the spinner doesn't stay
            // on forever. The row in the transcript is the error surface — no
            // separate `actionHint` for this flow.
            // The turn state below belongs to the session it was sent to.
            if ownsTurn, sid == sessionId {
                rollBackOptimisticTurn()
            }
            switch BusySendClassifier.classify(error) {
            case .delivered:
                remove(prompt.id)
            case .refused(let reason):
                update(prompt.id) { $0.state = .failed; $0.failureReason = reason }
            case .uncertain:
                update(prompt.id) { $0.state = .uncertain; $0.failureReason = nil }
                // It may have landed: ask the box, so the row clears itself if so.
                refreshInbox()
                scheduleRefetch()
            }
            rebuildBlocks()
        }
    }

    /// Undo the running state `deliver` assumed for a send that started no turn.
    private func rollBackOptimisticTurn() {
        optimisticRunning = false
        let rolledBack = ChatStreamMerge.afterSendFailure(to: ChatStreamTurnState(
            running: running,
            turnComplete: turnComplete,
            streamingTailID: streamingTailID,
            locallyAnsweredQuestionIDs: locallyAnsweredQuestionIDs,
            questions: questions
        ))
        running = rolledBack.running
        turnComplete = rolledBack.turnComplete
        streamingTailID = rolledBack.streamingTailID
    }

    /// Drain ONE pending prompt now that the session is idle. One per idle
    /// edge: `deliver` sets `running = true` optimistically, so a second
    /// pending prompt waits for the next idle. Strict FIFO over `.waiting`
    /// rows (a `.failed`/`.sending` row is never auto-delivered).
    private func drainPendingPromptIfIdle() {
        guard !running, canMutate else { return }
        persistPending()
        guard let next = pendingPrompts.first(where: { $0.state == .waiting }) else { return }
        Task { @MainActor in await deliver(next) }
    }

    /// User-initiated retry of a failed (or "may have been sent") prompt. The
    /// ONLY path out of `.failed` / `.uncertain`. Reuses the prompt's id — row
    /// identity survives the retry — and its message id, sent as a `resend`,
    /// so a message that did reach the box is not run a second time, even when
    /// a handoff has moved the chat on since.
    ///
    /// A send-while-running row retried while the turn still runs goes back out
    /// the same way (same delivery); retried after the turn ended it is an
    /// ordinary idle send, so the model / agent choice applies.
    func retry(promptID: String) {
        if refusedWhilePaused() { return }
        guard pendingPrompts.contains(where: {
            $0.id == promptID && ($0.state == .failed || $0.state == .uncertain)
        }) else { return }
        update(promptID) {
            $0.resend = true
            // A row saved by an earlier version has no id: from here on it does.
            $0.messageID = $0.messageID ?? PendingPrompt.mintMessageID()
        }
        // Saving drops a row another screen has taken over meanwhile.
        guard let index = pendingPrompts.firstIndex(where: { $0.id == promptID }) else { return }
        switch gate(.send) {
        case .refuse(let reason):
            actionHint = reason
            return
        case .hold:
            // Back to waiting; it goes out once the session is known to be ordinary.
            var held = pendingPrompts[index]
            held.delivery = nil
            held.failureReason = nil
            held.state = .waiting
            pendingPrompts[index] = held
            persistPending()
            rebuildBlocks()
            return
        case .run:
            break
        }
        if pendingPrompts[index].isBusySend, running || handingOff {
            let busyRow = pendingPrompts[index]
            Task { @MainActor in await postWhileRunning(busyRow) }
            return
        }
        var prompt = pendingPrompts[index]
        prompt.delivery = nil
        prompt.failureReason = nil
        prompt.state = .waiting
        pendingPrompts[index] = prompt
        persistPending()
        if !running {
            Task { @MainActor in await deliver(prompt) }
        }
    }

    /// Bring over the messages still held under sessions this one replaced while the chat wasn't open.
    func adoptHeld(_ previous: [HandoffPreviousEntry]) {
        guard !isReadOnly else { return }
        let all = PendingPromptStore.load()
        let next = PendingPromptStore.adopting(all, previous: previous, into: sessionId)
        guard next != all else { return }
        PendingPromptStore.save(next)
        pendingPrompts = PendingPromptStore.prompts(for: sessionId, in: next)
        savedPrompts = pendingPrompts
        rebuildBlocks()
        drainPendingPromptIfIdle()
    }

    /// Set a pending row's state, persisting and publishing it.
    private func mark(_ prompt: PendingPrompt, _ state: PendingPrompt.State) {
        update(prompt.id) { $0.state = state }
    }

    /// Edit one pending row in place, persisting and publishing the result. A
    /// row that has already left the outbox is left alone.
    private func update(_ id: String, _ edit: (inout PendingPrompt) -> Void) {
        guard let index = pendingPrompts.firstIndex(where: { $0.id == id }) else { return }
        var updated = pendingPrompts[index]
        edit(&updated)
        pendingPrompts[index] = updated
        persistPending()
    }

    /// Remove a pending row, persisting and publishing the result.
    private func remove(_ id: String) {
        pendingPrompts = PendingPromptStore.remove(id: id, from: pendingPrompts)
        persistPending()
    }

    /// Write this screen's changes without touching any other row, and pick up what others did to its own.
    private func persistPending() {
        let all = PendingPromptStore.load()
        let merged = PendingPromptStore.merging(pendingPrompts, saved: savedPrompts, sessionId: sessionId, into: all)
        if merged.all != all { PendingPromptStore.save(merged.all) }
        if merged.rows != pendingPrompts { pendingPrompts = merged.rows }
        savedPrompts = merged.rows
    }

    /// Interrupt the running turn.
    func abort() {
        guard requireMutation() else { return }
        Task {
            do { try await api.abort(sessionId: sessionId) }
            catch { await MainActor.run { actionHint = "Couldn't stop the turn — check the connection" } }
        }
    }

    /// Compact the session to free context.
    ///
    /// Compact used to fire blind — no confirmation and no feedback that context
    /// was freed. Both the overflow action (now confirm-gated) and the compact
    /// route here, and both surface the outcome through the composer
    /// `actionHint` bus so a compact is never silent:
    /// - success surfaces "Compacted — context freed" and schedules the store's
    ///   standard refresh, so the next `context` frame the box pushes shows the
    ///   new headroom in the header pill (the `pct` arrives by push on
    ///   `session.next.step.ended`, so it reflects the freed context once the
    ///   conversation resumes);
    /// - failure surfaces "Compact failed — check the connection".
    func compact() {
        if refusedWhilePaused() { return }
        if handingOff {
            actionHint = HandoffWords.starting
            return
        }
        guard requireMutation() else { return }
        Task {
            do {
                try await api.compactSession(sessionId: sessionId)
                await MainActor.run {
                    actionHint = "Compacted — context freed"
                    scheduleRefetch()
                }
            } catch {
                await MainActor.run { actionHint = "Compact failed — check the connection" }
            }
        }
    }

    private func replyToLatestPermission(_ reply: PermissionReply) {
        guard let permission = newestPermission else { return }
        replyPermission(permission, reply: reply)
    }

    /// Answer the newest pending question from a spoken `choice`: a bare
    /// "yes"/"no" token, a numbered option (1..n), or an option label / free
    /// text. Returns a hint (non-nil) when no question is pending — the caller
    /// surfaces it; nil when answered.
    private func answerLatestQuestion(choice: String) -> String? {
        guard let question = newestQuestion, let first = question.questions.first else {
            return "No question waiting"
        }
        let trimmed = choice.trimmingCharacters(in: .whitespacesAndNewlines)
        let optionIndex: Int?
        if let asNumber = Int(trimmed), asNumber >= 1, asNumber <= first.options.count {
            optionIndex = asNumber - 1
        } else if let labelIndex = first.options.firstIndex(where: {
            $0.label.compare(trimmed, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame
        }) {
            optionIndex = labelIndex
        } else {
            optionIndex = nil
        }
        var answers = [[String]]()
        for (index, q) in question.questions.enumerated() {
            if let optionIndex, q.options.indices.contains(optionIndex) {
                answers.append([q.options[optionIndex].label])
            } else if index == 0 {
                // Free-form answer applies to the spoken question (the first).
                answers.append([trimmed])
            } else {
                answers.append([])
            }
        }
        replyQuestion(question, answers: answers)
        return nil
    }

    // MARK: - Header

    /// The newest pending permission, if any (rendered as a tail card).
    var newestPermission: PermissionRequest? { permissions.last }

    /// Partition the pending questions into the plan-exit one and the generic remaining one. The split is the BOX's
    /// call (`question.plan`, set when a `plan_exit` tool call matched the question's callID), so the plan card and
    /// the generic question card can never render for the same question. An older box sets none: every question is
    /// generic and its options still answer it.
    /// `nonisolated`: pure (value-in, value-out), so it is directly unit-testable from a nonisolated XCTest body.
    nonisolated static func splitQuestions(_ questions: [QuestionRequest]) -> (planExit: QuestionRequest?, generic: QuestionRequest?) {
        (questions.last(where: { $0.plan != nil }), questions.last(where: { $0.plan == nil }))
    }

    /// The newest pending question EXCLUDING the plan_exit question (which is
    /// rendered by the dedicated plan card).
    var newestQuestion: QuestionRequest? {
        Self.splitQuestions(questions).generic
    }

    /// The question drawn as the transcript's own card.
    private var drawnQuestion: QuestionRequest? {
        Self.splitQuestions(questions.filter { !cardQuestionIDs.contains($0.id) }).generic
    }

    /// The newest plan_exit question, when one is pending.
    var newestPlanQuestion: QuestionRequest? {
        Self.splitQuestions(questions).planExit
    }

    /// True when at least one blocking card (permission / plan / question) is
    /// present, driving the one-time scroll-to-bottom on arrival (BET-1214).
    var hasBlockingCard: Bool {
        newestPermission != nil || newestPlanQuestion != nil || drawnQuestion != nil
    }

    /// The pure transition rule for the one-time auto-scroll when a blocking
    /// card arrives: scroll exactly on the no-card → card edge, never on a
    /// present→present rebuild or a card-leaving transition, and re-arm the
    /// guard the moment a card is present (so a later card re-arrival fires
    /// again). Unit-tested so "once per transition, not per rebuild" cannot
    /// drift (BET-1214).
    /// `nonisolated`: pure (value-in, value-out), so it is directly
    /// unit-testable from a nonisolated XCTest body.
    nonisolated static func shouldScrollForCardArrival(_ nowPresent: Bool, wasPresent: Bool) -> (scroll: Bool, present: Bool) {
        (scroll: nowPresent && !wasPresent, present: nowPresent)
    }

    /// When the current turn started (nil when idle). The running row measures
    /// live elapsed against its own 1s tick rather than stream-state changes
    /// (BET-630, D1).
    var runningStart: Date? { runningSince }
}

// MARK: - WS02: chat cards, mutation policy, jump to a message

extension ChatSessionStore {

    // MARK: Mapper inputs (WS01 M-01-1)

    /// Everything the transcript mapper needs besides the messages: the reasoning
    /// switch, the running gate, the live `/command` origins, the latest live
    /// truncation warning and this session's live media.
    fileprivate func mapOptions() -> TranscriptMapOptions {
        TranscriptMapOptions(
            showReasoning: TranscriptDisplayOptions.showDetails,
            running: running,
            liveCommands: commandByMessageID.mapValues {
                TranscriptCommandOrigin.fromLive(name: $0.name, arguments: $0.arguments)
            },
            liveTruncation: truncation.flatMap { TranscriptLiveTruncation.from(payload: $0) },
            liveMedia: TranscriptMediaStore.shared.entries(for: sessionId),
            runStore: eventStore.sessionStates[sessionId]?.liveRuns.store ?? TranscriptRunStore(),
            backgroundNames: backgroundNames,
            askingMessageIDs: askedMessageIDs,
            artifacts: replyArtifacts,
            storedJobIDs: Set(jobStatusByID.keys),
            jobs: taskJobs
        )
    }

    /// Read this chat's schedules and hooks once when the transcript first holds a background message they could name
    /// (and again for a message from one added since), so its source row can say which check it is. The names only dress a
    /// row: a failed read leaves the row named from the box's wrapper text or by its label alone, and is not retried in a loop.
    fileprivate func refreshBackgroundNamesIfNeeded() {
        guard !isReadOnly else { return }
        let missing = backgroundNames.unresolved(in: messages).subtracting(backgroundNameKeysTried)
        guard !missing.isEmpty else { return }
        backgroundNameKeysTried.formUnion(missing)
        let sid = sessionId
        Task { [weak self] in
            guard let self else { return }
            let schedules = (try? await self.api.listSchedules(sessionId: sid)) ?? []
            let hooks = (try? await self.api.listWebhooks(sessionId: sid)) ?? []
            guard sid == self.sessionId else { return }
            let names = BackgroundSourceNames.build(schedules: schedules, webhooks: hooks)
            if names != self.backgroundNames {
                self.backgroundNames = names
                self.remap()
            }
        }
    }

    /// Re-map the canonical messages (the live inputs changed) under the same
    /// no-blank-clobber guard the voice-note / widget refreshes use, then rebuild.
    fileprivate func remap() {
        let remapped = ChatTranscriptMapper.blocks(
            from: presentedMessages, voiceNotes: voiceNotes, widgets: widgets, options: mapOptions())
        if !(remapped.isEmpty && !transcript.isEmpty) {
            transcript = remapped
        }
        rebuildBlocks()
    }

    // MARK: Stream-fed cards

    /// Copy this session's chat-card state out of the event store. Returns whether
    /// the `/command` origins changed (the transcript must then be re-mapped).
    fileprivate func applyChatCards(from s: MantaSessionStreamState) -> Bool {
        if retry != s.retry { retry = s.retry }

        let commands = s.commands.values
        let commandsChanged = commands != commandByMessageID
        if commandsChanged { commandByMessageID = commands }

        // --- compaction card: visible until its 3 s hold after "ended" is over,
        // then hidden for good (the event store keeps the state for the app's
        // lifetime, so a copy cleared by a timer would be resurrected by the next
        // snapshot). The first snapshot seeds the latch, so opening a chat never
        // shows a stale card; one still RUNNING at open is shown.
        if compactionLatch == nil {
            let seed = s.compaction?.phase == .running ? s.compactionGeneration - 1 : s.compactionGeneration
            compactionLatch = ChatCardExpiryLatch(seed: seed)
        }
        if let card = s.compaction, var latch = compactionLatch {
            let verdict = latch.observe(key: card.generation, expiring: card.phase == .done)
            compactionLatch = latch
            let shown: ChatCardCompactionState? = verdict.visible ? card : nil
            if compaction != shown { compaction = shown }
            if let key = verdict.schedule {
                compactionExpiry?.cancel()
                compactionExpiry = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                    guard !Task.isCancelled else { return }
                    self?.expireCompaction(key)
                }
            }
        } else if compaction != nil {
            compaction = nil
        }

        // --- "Compacted while you were away": 10 s, once per notice.
        if noticeLatch == nil { noticeLatch = ChatCardExpiryLatch(seed: s.compactionNoticeSeq) }
        if let notice = s.compactionNotice, var latch = noticeLatch {
            let verdict = latch.observe(key: s.compactionNoticeSeq, expiring: true)
            noticeLatch = latch
            let shown: ChatCardCompactionNotice? = verdict.visible ? notice : nil
            if compactionNotice != shown { compactionNotice = shown }
            if let key = verdict.schedule {
                noticeExpiry?.cancel()
                noticeExpiry = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 10_000_000_000)
                    guard !Task.isCancelled else { return }
                    self?.expireNotice(key)
                }
            }
        } else if compactionNotice != nil {
            compactionNotice = nil
        }

        // --- the compaction rewrote the timeline: refetch ONCE per signal (the
        // first snapshot only seeds the counter).
        if let last = lastTranscriptStaleSeq, last != s.transcriptStaleSeq { scheduleRefetch() }
        lastTranscriptStaleSeq = s.transcriptStaleSeq

        return commandsChanged
    }

    fileprivate func expireCompaction(_ key: Int) {
        compactionLatch?.expire(key)
        if compaction?.generation == key { compaction = nil }
    }

    fileprivate func expireNotice(_ key: Int) {
        noticeLatch?.expire(key)
        compactionNotice = nil
    }

    /// × on the pinned send-error line: hides THIS occurrence only.
    func dismissSessionError() {
        dismissedSessionErrorSeq = eventStore.sessionStates[sessionId]?.sessionErrorSeq
        sessionError = nil
        rebuildBlocks()
    }

    // MARK: Progress ("Blocked — needs a decision")

    /// The model's own progress report. Ambient: a failure keeps the last value.
    func refreshProgress() {
        guard !isReadOnly else { return }
        let sid = sessionId
        Task {
            do {
                let latest = try await api.progressGet(sessionID: sid)
                guard sid == sessionId else { return }
                if progress != latest { progress = latest }
            } catch {
                NSLog("[chat-cards] couldn't read the progress report for %@: %@", sessionId, String(describing: error))
            }
        }
    }

    /// The progress report, only while it says the model is blocked.
    var blockedProgress: MantaProgress? {
        progress.flatMap { ChatCardProgressRule.isBlocked(state: $0.state) ? $0 : nil }
    }

    // MARK: Mutation policy

    /// The ownership store pushes who may change this conversation. A read-only
    /// (subagent) store never leaves `.resolving` — it is read-only through
    /// `isReadOnly`.
    func applyMutationPolicy(_ policy: ChatCardMutationPolicy) {
        guard !isReadOnly, policy != mutationPolicy else { return }
        mutationPolicy = policy
        rebuildBlocks()
        switch policy {
        case .readOnlyJob:
            // Held messages can never go anywhere now: fail them with the reason.
            var changed = false
            for index in pendingPrompts.indices where pendingPrompts[index].state == .waiting {
                pendingPrompts[index].state = .failed
                pendingPrompts[index].failureReason = ChatCardMutationGate.readOnlyJobMessage
                changed = true
            }
            if changed { persistPending() }
            rebuildBlocks()
        case .allowed:
            drainPendingPromptIfIdle()
        case .resolving:
            break
        }
    }

    fileprivate func gate(_ action: ChatCardMutationAction) -> ChatCardGateDecision {
        if isReadOnly { return .refuse("This is a read-only view") }
        return ChatCardMutationGate.decide(policy: mutationPolicy, action: action)
    }

    /// Whether a user action that is not a send may run now; reports why not.
    fileprivate func requireMutation() -> Bool {
        switch gate(.mutate) {
        case .run:
            return true
        case .hold:
            return false
        case .refuse(let reason):
            actionHint = reason
            return false
        }
    }

    // MARK: Side chats

    func updateAsks(_ new: TranscriptAsks?) {
        guard asks != new else { return }
        asks = new
        rebuildBlocks()
    }

    /// The box also sends a question it holds in the old form, for older apps: with its card shown, that form is
    /// a second copy.
    func updateCardQuestions(_ ids: Set<String>) {
        guard cardQuestionIDs != ids else { return }
        cardQuestionIDs = ids
        rebuildBlocks()
    }

    /// "Run again" and "Drop": an ordinary message from the user. nil: it was sent (or is held to be sent);
    /// else why it wasn't.
    func sendReporting(text: String, model: SendPromptInput.Model?, agent: String?) async -> String? {
        if case .refuse(let reason) = gate(.send) { return reason }
        let before = Set(pendingPrompts.map(\.id))
        await sendOrSteer(text: text, attachments: [], model: model, agent: agent)
        let failed = pendingPrompts.first {
            !before.contains($0.id) && ($0.state == .failed || $0.state == .uncertain)
        }
        guard let failed else { return nil }
        return failed.failureReason ?? "it may not have arrived"
    }

    // MARK: Jump to a message (C2 `.message`, F10)

    /// Open the transcript at `messageID`: a slice of the history that starts at
    /// it. Latest call wins. The screen stops following the tail the moment this
    /// returns (the phase is set synchronously), before any row changes.
    func focus(messageID: String, in part: String? = nil) {
        focusPartID = part
        focusToken += 1
        highlightedToken = nil
        focusedRowID = nil
        highlightClear?.cancel()
        focusTargetID = nil
        focusPhase = ChatCardFocusMachine.reduce(focusPhase, event: .focus(id: messageID, token: focusToken))
        scheduleRefetch()
    }

    /// Leave the jump: back to the newest messages (the normal window), refetched.
    func clearFocus() {
        guard focusPhase != .none else { return }
        endFocus()
        messageLimit = Self.initialMessageLimit
        scheduleRefetch()
    }

    /// Drop the slice and the highlight without touching the loaded window.
    fileprivate func endFocus() {
        focusPhase = ChatCardFocusMachine.reduce(focusPhase, event: .clear)
        focusTargetID = nil
        focusedRowID = nil
        highlightedToken = nil
        highlightClear?.cancel()
        highlightClear = nil
        recomputePresented()
        remap()
    }

    /// "Load earlier" while a message is focused: the messages above it are already
    /// loaded and merely hidden — reveal them (a prepend, no jump), keep the window
    /// as it is, and only widen it when there was nothing to reveal.
    fileprivate func loadEarlierWhileFocused() {
        let action = ChatCardFocusPolicy.loadEarlierAction(index: focusSliceOffset)
        endFocus()
        if action == .revealLocalThenWiden { loadEarlier() }
    }

    /// Re-locate the focused message by id in the freshly fetched window.
    fileprivate func planFocus(limit: Int) {
        let target: String
        let token: Int
        switch focusPhase {
        case .locating(let id, let t), .presented(let id, let t):
            target = id
            token = t
        case .none, .failed:
            return
        }
        if thread?.visible.contains(where: { $0.messages.contains { $0.info.id == target } }) == true {
            presentFocus(target: target, token: token)
            return
        }
        // Held by an earlier part: the live one only has to be read whole, however long it is.
        let elsewhere = focusPartID.map { $0 != sessionId } ?? false
        let plan = ChatCardFocusPlanner.next(
            target: target,
            messageIDs: messages.map(\.info.id),
            limit: limit,
            hasEarlier: windowHasEarlier,
            cap: elsewhere ? Int.max : ChatCardFocusPlanner.defaultCap,
            step: elsewhere ? ChatCardFocusPlanner.defaultCap : Self.earlierMessageStep
        )
        switch plan {
        case .present:
            presentFocus(target: target, token: token)
        case .widen(let newLimit):
            messageLimit = newLimit
            fetchPending = true
        case .tooFarBack:
            failFocus(.tooFarBack(token: token), clear: true)
        case .notFound:
            // It may be in an earlier part of the conversation: load them one at a time.
            if capabilities.has(.handoffThread) == true {
                walkFocus(target: target, token: token)
            } else {
                failFocus(.notFound(token: token), clear: false)
            }
        }
    }

    /// A jump that cannot be done: say why, and leave focus.
    fileprivate func failFocus(_ event: ChatCardFocusEvent, clear: Bool) {
        guard case .failed(let message) = ChatCardFocusMachine.reduce(focusPhase, event: event) else { return }
        actionHint = message
        if clear { clearFocus() } else { endFocus() }
    }

    /// `presentedMessages` = the slice that starts at the focused message, or all
    /// of `messages`.
    fileprivate func recomputePresented() {
        if case .presented = focusPhase, let id = focusTargetID,
           let index = messages.firstIndex(where: { $0.info.id == id }) {
            presentedMessages = Array(messages[index...])
            focusSliceOffset = index
        } else {
            presentedMessages = messages
            focusSliceOffset = 0
        }
        if focusPhase != .none || earlierSliced { remapEarlier() }
        publishHasEarlier()
    }

    /// "Load earlier" is offered when the window is a view onto longer history, or
    /// while a slice hides loaded messages above the target.
    fileprivate func publishHasEarlier() {
        let moreParts = earlierStep != nil
        let value = windowHasEarlier || focusSliceOffset > 0 || moreParts
        if hasEarlier != value { hasEarlier = value }
    }

    fileprivate var earlierStep: ChatThreadStep? {
        ChatThread.loadStep(thread, lookupFailed: threadLookupFailed, liveComplete: !windowHasEarlier,
                            initial: Self.initialMessageLimit, step: Self.earlierMessageStep)
    }

    /// Highlight the target row once per jump — but only when the target itself
    /// produces a row (an unfinished or empty message must not highlight whatever
    /// happens to follow it).
    fileprivate func resolveFocusHighlight() {
        guard case .presented(let id, let token) = focusPhase, highlightedToken != token else { return }
        highlightedToken = token
        let loaded = messages + (thread?.shown.flatMap(\.messages) ?? [])
        guard let target = loaded.first(where: { $0.info.id == id }) else { return }
        let ownBlocks = ChatTranscriptMapper.blocks(
            from: [target], voiceNotes: voiceNotes, widgets: widgets, options: mapOptions())
        // A hit inside the handoff text opens it.
        if case .handoffRow(let row)? = ownBlocks.first { handoffToOpen = row }
        // And one inside "What Manta passed on" opens its fold.
        if case .passedOn(let passedOn)? = ownBlocks.first,
           !TranscriptExpansionStore.shared.isExpanded(passedOn.rowID) {
            TranscriptExpansionStore.shared.toggle(passedOn.rowID)
        }
        let unfinished = target.info.role.rawValue == "assistant" && target.info.time?.completed == nil
        switch ChatCardFocusHighlight.resolve(
            targetBlockCount: ownBlocks.count,
            targetIsUnfinishedAssistant: unfinished,
            sliceRowIDs: rows.map(\.id)
        ) {
        case .row(let rowID):
            focusedRowID = rowID
            highlightClear?.cancel()
            highlightClear = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                guard !Task.isCancelled else { return }
                self?.focusedRowID = nil
            }
        case .unfinished:
            actionHint = ChatCardFocusHighlight.unfinishedHint
        case .nothingToShow:
            actionHint = ChatCardFocusHighlight.nothingToShowHint
        }
    }
}

// MARK: - One conversation, several sessions

extension ChatSessionStore {

    /// The conversation continues in `successor`. The screen stays: what is loaded of the live part becomes an
    /// earlier part (on a box with `handoff-thread-1`), and everything that describes the current session starts
    /// again. An older box shows the new session only, as before.
    func move(to successor: String, from source: String) {
        guard !isReadOnly, ChatThread.allowsMove(thread, current: sessionId, from: source, to: successor) else { return }
        let old = sessionId
        // A jump still looking for its message carries on in the successor.
        var jump: String?
        if case .locating(let id, _) = focusPhase { jump = id }
        let jumpPart = focusPartID ?? old
        if capabilities.has(.handoffThread) == true {
            var next = thread ?? ChatThread(liveSessionId: old)
            next.move(to: successor, leaving: ChatThreadPart(
                sessionId: old, messages: messages, limit: messageLimit, complete: liveComplete, deleted: false))
            thread = next
            earlierNotes[old] = voiceNotes
        } else {
            thread = nil
        }
        sessionId = successor
        resetLiveState()
        PendingPromptStore.save(PendingPromptStore.moving(PendingPromptStore.load(), from: old, to: successor))
        pendingPrompts = PendingPromptStore.prompts(for: successor, in: PendingPromptStore.load())
        savedPrompts = pendingPrompts
        if onScreen {
            eventStore.setFocus(owner: focusOwner, sessions: [successor])
            eventStore.unregisterSession(old)
            eventStore.registerSession(successor)
        }
        remapEarlier()
        publishHasEarlier()
        rebuildBlocks()
        refreshWidgets()
        applyStreamState()
        scheduleRefetch()
        refreshContextFromTranscript()
        refreshInbox()
        refreshProgress()
        refreshThread()
        Task { await refreshVoiceNotes() }
        // Its last reply may have finished after it was last read.
        refetchEarlierPartSoon(old)
        if let jump { focus(messageID: jump, in: jumpPart) }
    }

    /// Everything that is about the current session, not the conversation.
    private func resetLiveState() {
        focusPhase = .none
        focusTargetID = nil
        focusedRowID = nil
        highlightedToken = nil
        highlightClear?.cancel()
        focusSliceOffset = 0
        messageLimit = Self.initialMessageLimit
        windowHasEarlier = false
        liveFetched = false
        openReadFailed = false
        threadLookupFailed = false
        messages = []
        presentedMessages = []
        transcript = []
        voiceNotes = []
        voiceNoteMap = [:]
        widgets = []
        inProgressText = ""
        trailingRun = nil
        liveTurnTokens = 0
        transcriptConnGen = nil
        preTurnSteps = []
        turnRan = false
        running = false
        turnComplete = false
        context = nil
        transcriptContext = nil
        cache = nil
        transcriptCache = nil
        truncation = nil
        sessionError = nil
        dismissedSessionErrorSeq = nil
        retry = nil
        compactionExpiry?.cancel()
        noticeExpiry?.cancel()
        compactionLatch = nil
        noticeLatch = nil
        compaction = nil
        compactionNotice = nil
        lastTranscriptStaleSeq = nil
        progress = nil
        commandByMessageID = [:]
        todos = nil
        transcriptTodos = nil
        todosDismissed = nil
        todosExpanded = TodoCardExpansion.shared.isExpanded(sessionId)
        questions = []
        locallyAnsweredQuestionIDs = []
        permissions = []
        lastAppliedPermissions = nil
        planOn = nil
        subagents = []
        transcriptChildIDs = []
        liveChildIDs = []
        inboxTracker = InboxTracker()
        inboxItems = []
        inboxBusyIDs = []
        backgroundNames = BackgroundSourceNames()
        backgroundNameKeysTried = []
        staleMembershipRefetched = false
        lastRunRebuildSeq = eventStore.sessionStates[sessionId]?.liveRuns.rebuildSeq ?? 0
        optimisticRunning = false
        runningSince = nil
        streamingTailID = ""
        lastRunning = nil
        lastComplete = nil
        completionArmed = true
        loadFailed = false
        mutationPolicy = .resolving
    }

    /// Ask the box which sessions form this conversation. A newer live session than the one shown moves to it.
    func refreshThread() {
        guard !isReadOnly, capabilities.has(.handoffThread) == true else { return }
        if readingThread {
            rereadThread = true
            return
        }
        readingThread = true
        Task {
            var asked: String
            repeat {
                rereadThread = false
                asked = sessionId
                await readThread()
            } while rereadThread || sessionId != asked
            readingThread = false
        }
    }

    private func handleHandoff(_ event: HandoffBusEvent) {
        let mine = Set(thread?.chain ?? []).union([sessionId])
        let into = event.successorId.map { mine.contains($0) } ?? false
        guard mine.contains(event.fromSessionId) || into || event.id == handoffRow?.id else { return }
        refreshThread()
    }

    /// The row of a box without `handoff-run-1`, from the records of the session `sessionId`.
    func setRecordsHandoff(_ row: HandoffThreadState?, sessionId: String) {
        recordsReading = HandoffReading(sessionId: sessionId, row: row)
        publishRecordsReading()
    }

    private func publishRecordsReading() {
        guard !isReadOnly, capabilities.has(.handoffRun) == false,
              let reading = recordsReading, reading.sessionId == sessionId else { return }
        publishHandoff(reading)
    }

    private func publishHandoff(_ reading: HandoffReading) {
        guard handoffReading != reading else { return }
        let changed = handoffReading?.row != reading.row
        handoffReading = reading
        if changed { rebuildBlocks() }
    }

    fileprivate func readThread() async {
        let sid = sessionId
        do {
            let info = try await api.thread(sessionId: sid)
            guard sid == sessionId else { return }
            var next = thread ?? ChatThread(liveSessionId: sid)
            let newer = next.adopt(info)
            thread = next
            threadLookupFailed = false
            threadReadRetries = 0
            // The row is the live session's. An answer that doesn't know this session says nothing about it.
            let answersThis = info.parts.contains { $0.sessionId == sid }
            if let newer {
                move(to: newer, from: sid)
            }
            if answersThis, capabilities.has(.handoffRun) == true {
                publishHandoff(HandoffReading(sessionId: info.liveSessionId, row: info.handoff))
            }
            if newer != nil { return }
            remapEarlier()
            publishHasEarlier()
            rebuildBlocks()
            openEarlierPartIfShort()
        } catch {
            NSLog("[thread] couldn't read the conversation of %@: %@", sid, String(describing: error))
            guard sid == sessionId else { return }
            // An answered conversation whose re-read failed keeps what it said, a pause included: ask again.
            if thread != nil {
                retryThreadRead()
                return
            }
            // With no answer yet, earlier history is unknown: say so, and let "Load earlier" ask again.
            threadLookupFailed = true
            actionHint = Self.earlierFailedHint
            publishHasEarlier()
        }
    }

    /// 2s, 4s, 8s, then say so; the next event, reconnect or turn asks again. Not a pause timer.
    private func retryThreadRead() {
        guard capabilities.has(.handoffRun) == true else { return }
        guard threadReadRetries < 3 else {
            actionHint = "Couldn't refresh the conversation — check the connection"
            return
        }
        threadReadRetries += 1
        let delay = UInt64(1_000_000_000) << UInt64(threadReadRetries)
        Task {
            try? await Task.sleep(nanoseconds: delay)
            refreshThread()
        }
    }

    /// A short live part reads one earlier part with it; a gap left by two switches is filled.
    fileprivate func openEarlierPartIfShort() {
        guard !loadingEarlier, !openReadFailed, let current = thread else { return }
        let step = current.missingSessionId.map { ChatThreadStep.read(sessionId: $0, limit: Self.initialMessageLimit) }
            ?? current.openStep(liveComplete: liveComplete, initial: Self.initialMessageLimit)
        guard case .read(let part, let limit)? = step else { return }
        loadingEarlier = true
        Task {
            openReadFailed = !(await readPart(part, limit: limit))
            loadingEarlier = false
        }
    }

    /// Read one earlier part. A deleted one says so in its place; any other failure says so and changes nothing.
    @discardableResult
    fileprivate func readPart(_ part: String, limit: Int, quiet: Bool = false) async -> Bool {
        let issued = eventStore.connGen
        let read: ChatThreadPart
        do {
            let loaded = try await api.messages(
                sessionId: part, limit: limit, slim: TranscriptDisplayOptions.fetchSlim,
                view: capabilities.has(.transcriptView) == true)
            eventStore.ingestRunViews(sessionId: part, messages: loaded, issuedConnGen: issued)
            read = .read(part, messages: loaded, limit: limit)
        } catch where ChatThread.isSessionGone(error) {
            read = .gone(part)
        } catch {
            NSLog("[thread] couldn't read the earlier part %@: %@", part, String(describing: error))
            if !quiet { actionHint = Self.earlierFailedHint }
            return false
        }
        // Dictated notes dress their rows; without them the words still show.
        let notes = (try? await api.voiceNotes(sessionId: part)) ?? earlierNotes[part] ?? []
        guard thread?.chain.contains(part) == true, part != sessionId else { return false }
        earlierNotes[part] = notes
        thread?.apply(read)
        remapEarlier()
        publishHasEarlier()
        rebuildBlocks()
        resolveFocusHighlight()
        return true
    }

    /// A late tool or subagent result of an earlier loaded part: read that part again, once.
    fileprivate func refetchEarlierPartSoon(_ part: String) {
        guard earlierRefetch[part] == nil,
              let loaded = thread?.shown.first(where: { $0.sessionId == part }), !loaded.deleted else { return }
        earlierRefetch[part] = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled, let self else { return }
            self.earlierRefetch[part] = nil
            // Room for what was added, so the part's first messages don't drop off.
            let shown = self.thread?.shown.first { $0.sessionId == part } ?? loaded
            await self.readPart(part, limit: shown.messages.count + Self.earlierMessageStep, quiet: true)
        }
    }

    /// The earlier parts' rows (from the focused message on, while a jump into them is showing).
    fileprivate func remapEarlier() {
        var parts = thread?.visible ?? []
        var sliced: String?
        earlierSliced = false
        if case .presented = focusPhase, let target = focusTargetID {
            earlierSliced = true
            if messages.contains(where: { $0.info.id == target }) {
                parts = []
            } else if let at = parts.firstIndex(where: { $0.messages.contains { $0.info.id == target } }),
                      let from = parts[at].messages.firstIndex(where: { $0.info.id == target }) {
                parts = Array(parts[at...])
                parts[0].messages = Array(parts[0].messages[from...])
                if from > 0 { sliced = parts[0].sessionId }
                focusSliceOffset = max(1, from + at)
            }
        }
        var blocks: [TranscriptBlock] = []
        var children: Set<String> = []
        for part in parts {
            if part.deleted {
                blocks.append(.sessionDeleted(part.sessionId))
                continue
            }
            if thread?.needsPlainRow(sessionId: part.sessionId, messages: part.messages,
                                     complete: part.complete && part.sessionId != sliced) == true {
                blocks.append(.handoffRow(TranscriptHandoffRow(sessionId: part.sessionId, text: nil)))
            }
            blocks += ChatTranscriptMapper.blocks(
                from: part.messages,
                voiceNotes: earlierNotes[part.sessionId] ?? [],
                widgets: widgetLiveStore?.widgets.values.filter { $0.sessionId == part.sessionId } ?? [],
                options: TranscriptMapOptions(
                    showReasoning: TranscriptDisplayOptions.showDetails,
                    running: false,
                    runStore: eventStore.sessionStates[part.sessionId]?.liveRuns.store ?? TranscriptRunStore(),
                    backgroundNames: backgroundNames,
                    askingMessageIDs: askedMessageIDs,
                    artifacts: replyArtifacts,
                    jobs: taskJobs
                ))
            children.formUnion(TaskStatusResolver.childSessionIDs(in: part.messages))
        }
        earlierBlocks = blocks
        earlierMessages = parts.flatMap(\.messages)
        earlierChildIDs = children
        updateChildRunning(eventStore.sessionStates)
    }

    fileprivate func presentFocus(target: String, token: Int) {
        focusTargetID = target
        focusPhase = ChatCardFocusMachine.reduce(focusPhase, event: .presented(token: token))
    }

    /// The target isn't in the live part: load earlier parts one at a time until it shows.
    fileprivate func walkFocus(target: String, token: Int) {
        guard walkingFocus != token else { return }
        walkingFocus = token
        Task {
            defer { if walkingFocus == token { walkingFocus = nil } }
            if thread == nil { await readThread() }
            guard thread != nil else {
                failFocus(.fetchFailed(token: token), clear: false)
                return
            }
            while case .locating(let id, let current) = focusPhase, id == target, current == token {
                switch thread?.jump(to: target, in: focusPartID, cap: ChatCardFocusPlanner.defaultCap) {
                case .present:
                    presentFocus(target: target, token: token)
                    recomputePresented()
                    remap()
                    resolveFocusHighlight()
                    return
                case .tooFarBack:
                    failFocus(.tooFarBack(token: token), clear: true)
                    return
                case .read(let part, let limit):
                    guard await readPart(part, limit: limit) else {
                        failFocus(.fetchFailed(token: token), clear: false)
                        return
                    }
                case .notFound, nil:
                    failFocus(.notFound(token: token), clear: false)
                    return
                }
            }
        }
    }
}
