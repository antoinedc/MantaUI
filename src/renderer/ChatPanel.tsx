// Chat panel for opencode chat-mode windows — Claude Code-style transcript.
//
// Layout intent:
//   - Full-width monospace transcript; no chat bubbles
//   - User messages prefixed with `>`; assistant messages with `●` in Claude's
//     accent orange
//   - Markdown for text parts (inline code, bold/italic, fenced code blocks,
//     lists, headers)
//   - Reasoning rendered as a dimmed italic `✻ Thinking…` block
//   - Running state shows a cycling loader + present-tense verb + live
//     elapsed seconds + tokens so far at the tail of the transcript
//   - Input is a single bordered box with a `>` prompt prefix
//
// No Electron-only deps — only `window.api.*` (the mobile HTTP server will
// shim that surface).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import { ArrowDown, X } from "lucide-react";
import type {
  DelegateApproval,
  DelegateApprovalTool,
  DelegateJobView,
  ForgeCheckRun,
  ForgeSecretCheck,
  ForgePullRequestView,
  OptimizerSummary,
  ProgressRecord,
  PullRequest,
  QuestionRequest,
  OpencodeMessage,
  NeedsYou,
} from "../shared/types";
import { useStore } from "./store";
import { useModelsPicker } from "./modelsPicker";
import { flashMessageRow } from "./messageFlash";
import { useShowWhereScroll } from "./work/useShowWhereScroll";
import {
  allTodosTerminal,
  OPTIMISTIC_COMMAND_PREFIX,
  buildOptimisticUserMessage,
  hideCardPendingRows,
  selectActiveTodos,
  turnInfoFromView,
  computeLiveTurn,
  shouldAutoRename,
  countUserTurns,
  buildTitlePromptInput,
  buildTitleInstruction,
  sanitizeGeneratedTitle,
  findSessionTitle,
  type EntryMotionState,
  type StaleCacheResult,
  type ContextBreakdown,
  type PendingScrollWin,
  type QuestionScrollWin,
  scrollElementToTail,
  MANTA_BUILTIN_NAMES,
  offeredBuiltinCommands,
  progressAttentionKind,
  titleCase,
  providersFromExcludedKeys,
  contextModelLabel,
  isUnknownChannelError,
} from "./chatUtils";
import {
  appendPromptHistory,
  makePermissionReplyHandler,
  makeQuestionReplyHandler,
  mimeToInputMode,
  writePlanSaved,
  readSavedDelegateModel,
  writeSavedDelegateModel,
  resolveActiveModel,
  resolveAgentMentions,
  splitSendableAttachments,
  type Attachment,
  type ModelSelection,
  type TaskContextValue,
  type TokenUsage,
} from "./chatShared";
import { crossesBoundary, shouldSwitch, boundaryPhrase, BOUNDARY } from "../shared/routingBoundary.mjs";
import { resolveMaxRunningJobs, takesBoxSlot } from "../shared/jobLimit.mjs";
// The box-level model catalog, per-session model choice, and agent catalog are
// subscribed INSIDE useComposerController now. ChatPanel keeps `setSessionChoice`
// only for the /clear model carry-forward.
import { readSessionAuto, sessionBoxSelection, setSessionChoice } from "./modelPrefs";
import { copySessionPrefs } from "./handoffCarry";
import { HANDING_OFF_NOW, PAUSED_WHY, handoffAnnouncement, type HandoffRowState } from "./handoff";
import { useShallow } from "zustand/react/shallow";
import { MantaLoader } from "./MantaLoader";
import { MeasureColumn } from "./MeasureColumn";
import { BlockedProgressCard, CompactionCard, PermissionCard, PlanCard, RetryCard } from "./Cards";
import { Button } from "./Button";
import {
  copyTools,
  nextPendingApproval,
  settleApprovalDecision,
  type ApprovalDecisionKind,
  type ApprovalDecisionState,
} from "./delegateApprovalFeedback";
import { DelegateApprovalCard, ReadOnlyJobBar, ScheduledTasksCard, SecretsCard, WebhooksCard } from "./PanelCards";
import { CardStack, type PinnedCardRender } from "./components/CardStack";
import { useSessionResources } from "./hooks/useSessionResources";
import { LineHeader, StoppedCard } from "./asks/LineParts";
import { LineNeeds } from "./asks/LineNeeds";
import type { AgentsRead } from "./agents/useAgentsRead";
import type { AskLine, AskState } from "../shared/askTypes";
import type { MainAsks } from "./asks/model";
import { useComposerController } from "./hooks/useComposerController";
import { useTranscriptState } from "./hooks/useTranscriptState";
import { underDraft, useCatchUp } from "./hooks/useCatchUp";
import { CatchUpPill } from "./CatchUpPill";
import { opencodeMessagesTracked } from "./runEpoch";
import { useTranscriptSelection } from "./hooks/useTranscriptSelection";
import { useSseBus } from "./hooks/useSseBus";
import { VoicePlaybackProvider } from "./hooks/useVoicePlayback";
import { Transcript } from "./Transcript";
import { ExplorerOwnerProvider } from "./explorer/ownerContext";
import type { ExplorerOwner } from "./explorer/types";
import { QuoteToolbar } from "./QuoteToolbar";
import { Composer } from "./Composer";
import { RoutineRunContext, type RoutineRunBinding, type RoutineRunContextValue } from "./routineRunContext";
import { RoutineComposer } from "./RoutineComposer";
import { RoutineReportCard, RoutineRunBar, routineHeaderChrome } from "./RoutineRunParts";
import { hasReportView } from "./routinesData";
import { SessionHeader } from "./SessionHeader";
import { ConvertToRoutineModal, followupFromJob } from "./ConvertToRoutineModal";
import { Modal } from "./Modal";
import { ConnectGithubPanel } from "./ConnectGithub";
import { buildVoiceNoteMap, concatUserMessageText, uncertainChatSendCopy } from "./chatUtils";
import { buildSourceNames } from "./backgroundMessages";
import { FOCUS_COMPOSER_EVENT, withPrefill, type FocusComposerDetail } from "./composerFocus";
import { useBoxCapability } from "./hooks/useBoxCapabilities";
import { UPDATE_BOX_NOTE_TEXT } from "./components/UpdateBoxNote";
import type { RowLocation } from "./toolActivity";
import type { OpencodeInboxItem, ScheduledJob, VoiceNoteRecord } from "../shared/types";
import { planBusySend, shouldClearDraft } from "./inboxState";
import { mintMessageId, sendWithRetry, transientSendFailureCopy } from "./sendRetry";
import { agentTaskRequest, pickAgentDispatch } from "./agentDispatch";
import { usePackageAgents } from "./packageAgents";
import { isLeadConversationWindow, useAgentConversation } from "./useAgentConversation";
import { agentModelSelection } from "./teamView";
import { isTaskQuestionId, openQuestionCounts, taskQuestionRequest } from "./agentDispatch";
import { OpenQuestionsByJobContext } from "./work/openSession";
import { useTaskQuestions } from "./hooks/useTaskQuestions";
import { PendingMessagesCard, type PendingCardItem } from "./PendingMessagesCard";
import { useHandoffPanel } from "./hooks/useHandoffPanel";
import { useThreadParts } from "./hooks/useThreadParts";
import { useAgentConversations } from "./agents/useAgentConversations";
import {
  DeletedSessionNotice,
  EarlierPartFold,
  HandoffStateRow,
  PreviousSessionBar,
} from "./HandoffParts";
import {
  backgroundApi,
  backgroundRequested,
  collectFinishedKeys,
  deriveBackgroundCards,
  isCardCandidate,
  withPendingAgentCards,
  type PendingAgentTask,
  parseSlashToken,
  sameBackgroundCards,
  splitSlashText,
  type BackgroundCard,
  type RunCommandInput,
} from "./backgroundRun";
import type { PendingVoiceNote } from "./VoiceNote";

// Attachment / AgentMention / TypeaheadState / TypeaheadRow are shared with
// the extracted composer components and live in ./chatShared.
// manta-local slash commands live in chatUtils.ts (MANTA_BUILTIN_COMMANDS /
// MANTA_BUILTIN_NAMES), shared with useTypeahead so execution and completion
// never diverge.

function buildHelpText(canStartNew: boolean): string {
  const lines = [
    "Slash commands (manta-local):",
    ...offeredBuiltinCommands(canStartNew).map((c) => `  /${c.name.padEnd(8)} — ${c.description}`),
    "",
    "Shortcuts:",
    "  ⏎               send",
    "  shift+⏎         newline",
    "  esc             interrupt while running",
    "  ctrl+o          toggle reasoning / verbose tool output",
    "  @               file / reference mention typeahead",
    "  @@              agent mention typeahead",
    "  drag-drop       attach files",
  ];
  return lines.join("\n");
}

type Props = {
  sessionId: string;
  // Context for session-level operations (fork creates a new tmux window in
  // the same project; delete kills this window). Null when the owning tmux
  // window was killed remotely while we still have the panel mounted — UI
  // hides fork/delete buttons in that case.
  tmuxSession: string | null;
  windowIndex: number | null;
  cwd: string;
  // True when this panel is the currently-visible one. All ChatPanels stay
  // mounted (display:none) so we need a prop to gate "global" UI like the
  // screenshot detection toast — only the active panel should render it.
  isActive: boolean;
  // BET-459: the session header is the single top-of-pane row and owns the
  // breadcrumb that used to live in the app titlebar.
  projectName?: string | null;
  winName?: string | null;
  // A prompt to send through the panel's OWN submit path once, on mount —
  // used by the optimistic "new session" flow so the first prompt + running
  // indicator appear immediately in the real chat view. Optional; present
  // only on the transient panel rendered while the tmux window is created.
  autoSubmit?: { text: string; model?: ModelSelection; plan?: boolean; attachments?: Attachment[] };
  // App-control (BET-840/841): App owns the single `appControl` bus listener
  // and reaches the open panel for a `switch-model` action through these.
  // `selectModel` is registered so a model-switch applies the override through
  // the SAME path the picker uses (no parallel setter that could drift). Both
  // optional — omitted in test harnesses that mount ChatPanel directly.
  registerModelControl?: (sessionId: string, apply: (m: ModelSelection) => void) => void;
  unregisterModelControl?: (sessionId: string) => void;
  // BET-795: a one-shot composer SEED — the inbox's "Start a session". Like
  // autoSubmit, delivered to the RIGHT session's panel, but it only fills the
  // composer (setInput); it does NOT submit. The user reviews + hits Enter.
  seedPrompt?: { text: string };
  // Auto-handoff "Previous sessions" (spec §9): this panel is the READ-ONLY view
  // of an older session shown inside the current pane. The composer is replaced
  // by the "Back to current" bar; no card, menu or send exists. Set only by the
  // parent panel's own previous-session view.
  readOnlyView?: { label: string; onBack: () => void };
  // Mounted on a routine run's session (spec §6.5): header crumb, the run bar, the instruction block and the report card. Its composer
  // (RoutineComposer) sends the report to the project chat; the run's own session is never written to.
  routineRun?: RoutineRunBinding;
  // A line of the list of asks, opened in place of the main conversation: it has no window, its own header, and a text box that says who it is to.
  askLine?: {
    title: string;
    state: AskState;
    placeholder: string;
    uploadProject: string | null;
    onBack: () => void;
    line: AskLine;
    project: string;
    show: (project: string, from: { sessionId: string; messageId: string }) => void;
    /** Home's Needs-you read: the cards of the line's work items come from it. */
    needs?: AgentsRead<NeedsYou>;
  };
  // What the main conversation shows about the lines, where the project's list is on.
  mainAsks?: MainAsks;
};

/** How long an idle send's transient inbox item may stay out of the pending card. */
const IDLE_SEND_HIDE_MS = 5000;
/** How long a message sent into a running turn keeps its own "sending" row after the box accepted it, if the box's list never shows it (delivered at once). */
const SENT_ROW_LINGER_MS = 1500;
/** After an idle send's request returns, how long new inbox items still count as that send's. */
const IDLE_SEND_SETTLE_MS = 3000;

const EMPTY_CONTEXT_BREAKDOWN: ContextBreakdown = {
  freshInput: 0, cacheRead: 0, cacheWrite: 0, totalInput: 0, pct: null, hasLimit: false, segments: [],
};

const NO_MESSAGES: OpencodeMessage[] = [];

export function ChatPanel({
  sessionId,
  tmuxSession,
  windowIndex,
  cwd,
  isActive,
  projectName = null,
  winName = null,
  autoSubmit,
  registerModelControl,
  unregisterModelControl,
  seedPrompt,
  readOnlyView,
  routineRun,
  askLine,
  mainAsks,
}: Props) {
  // chatAutoAllow / setChatAutoAllow / optInModels / optInModel are subscribed
  // INSIDE useComposerController now (they feed the composer's trust toggle +
  // model picker). ChatPanel keeps only what its OWN (non-composer) paths read.
  // A panel belongs to a CONVERSATION: after a handoff `sessionId` is a new value inside the same mounted panel (App keys
  // panels by conversation). Effects keyed on `conversationId` survive that; those keyed on `sessionId` start over.
  const [conversationId] = useState(sessionId);
  const autoRenameSessions = useStore((s) => s.autoRenameSessions);
  const pushAppToast = useStore((s) => s.pushAppToast);
  // Path links in this transcript belong to this session's Explorer. Only a
  // real chat window has one: a read-only previous-session view, a routine run
  // or a pane whose window is gone gets no owner, so no path links render.
  // An AGENT's conversation (profile v5): the ordinary chat with what doesn't apply taken away (branch chip, Explorer, fork, delete,
  // plan mode, trust toggle, schedules / secrets / webhooks) and the model picker kept, starting on the agent's own model.
  const agentChat = useAgentConversation(sessionId, tmuxSession, cwd);
  const { agents: agentList } = usePackageAgents();
  const agentInfo = agentChat ? agentList?.find((a) => a.slug === agentChat.slug) : null;
  const agentModelId = agentInfo?.model;
  const agentEffort = agentInfo?.effort;
  // Only the lead (Manta) can start a new conversation of its own; a specialist's existing ones stay readable and nothing here starts another
  // (the box refuses it too).
  const canStartNew = !agentChat || agentList?.find((a) => a.slug === agentChat.slug)?.role === "lead";
  const agentDefaultModel = useMemo(() => agentModelSelection(agentModelId, agentEffort), [agentModelId, agentEffort]);
  const hasExplorer = tmuxSession != null && windowIndex != null && !readOnlyView && !routineRun && !agentChat && !!cwd;
  const explorerOwner = useMemo<ExplorerOwner | null>(
    () => (hasExplorer ? { sessionId, cwd } : null),
    [hasExplorer, sessionId, cwd],
  );
  const configDefaultModel = useStore((s) => s.defaultModel);
  // BET-1274 10d: the routing preset drives the Auto row's display label; the
  // value lives on the same store block Settings writes (modelRouting.preset).
  const routingPreset = useStore((s) => s.modelRouting?.preset);
  // Optimizer P2.3 (BET-1345): the eco level the last routing decision
  // reported (trace.target.eco). Drives the Auto-row label ("Eco") — the preset
  // key itself stays pinned at "balanced" in config; eco is runtime routing
  // state, never a config change.
  const [routingEco, setRoutingEco] = useState<number>(0);
  // BET-1347: this conversation's optimizer savings %, for the "↓ N% this
  // conversation" pill next to the usage dial. Fetched once per conversation
  // from the shared summary (bySession.savedPct is a 0..1 fraction); null when
  // absent → the pill is not rendered.
  const [optSavingPct, setOptSavingPct] = useState<number | null>(null);
  // Fetch this conversation's optimizer savings once per switch into it. The
  // summary is memoized server-side (10 min), so this is cheap and bounded.
  useEffect(() => {
    let alive = true;
    setOptSavingPct(null);
    window.api
      .optimizerSummary()
      .then((s: OptimizerSummary | { supported: false }) => {
        if (!alive || !s || !s.supported) return;
        const row = (s.bySession ?? []).find((e) => e.sessionID === sessionId);
        if (row && typeof row.savedPct === "number" && row.savedPct > 0) {
          setOptSavingPct(Math.round(row.savedPct * 100));
        }
      })
      .catch(() => {
        /* silent — absent savings never hides the pill with a fake 0 */
      });
    return () => {
      alive = false;
    };
  }, [sessionId]);
  const hiddenStatusItems = useStore((s) => s.hiddenStatusItems);
  // BET-789: the "Connect GitHub…" offer's per-box dismissal flag. Once set,
  // the offer never re-appears until the config flag is cleared.
  const forgeConnectOfferDismissed = useStore((s) => s.forgeConnectOfferDismissed);
  // User-configured Anthropic prompt cache TTL — drives the "/clear to
  // save Nk tokens" pill when the session has been idle past this TTL.
  // manta doesn't set the real cache_control.ttl on requests; this is the
  // user's claim about what opencode is sending. See AppConfig comment.
  // Server-owned resource cards (⏰ schedules, 🔑 secrets, 🪝 webhooks) —
  // state, refresh callbacks, poll effects, session resets, and the mobile
  // `manta-open-*` window-event bridges. Extracted to a self-contained hook
  // (BET-63) because none of it touches the SSE / pin-to-bottom / message core.
  const resources = useSessionResources(sessionId, isActive, { pollWebhooks: !!agentChat });
  const {
    openPanel,
    togglePanel,
    closePanel,
    schedules,
    setSchedules,
    scheduleError,
    setScheduleError,
    refreshSchedules,
    secrets,
    setSecrets,
    secretError,
    setSecretError,
    refreshSecrets,
    webhooks,
    setWebhooks,
    webhookError,
    setWebhookError,
    refreshWebhooks,
  } = resources;

  // BET-418 §A: pre-flight background-job approvals. When trust mode is OFF
  // and the model's `delegate` call declared `tools`, the server holds the
  // call and publishes a pending approval; this panel polls for it and shows
  // ONE card (Start / Edit access / Not now). The 3s poll is fast enough that
  // the card appears within the 2-min approval window. Cleared on session
  // change. Trust mode (chatAutoAllow) skips the card server-side, so none
  // arrive here.
  const [pendingApproval, setPendingApproval] = useState<DelegateApproval | null>(null);
  // The box refused the edited rules (or couldn't be reached): shown on the approval card.
  const [approvalError, setApprovalError] = useState<string | null>(null);
  // Cleared when a DIFFERENT approval shows; a refused approval comes back with
  // the same id and keeps the message the box gave for it.
  const approvalErrorId = pendingApproval?.id ?? null;
  const lastApprovalIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (approvalErrorId === null) return;
    if (approvalErrorId !== lastApprovalIdRef.current) setApprovalError(null);
    lastApprovalIdRef.current = approvalErrorId;
  }, [approvalErrorId]);
  const chatAutoAllowApproval = useStore((s) => s.chatAutoAllow);

  // BET-794/867: forge ship + merge for this session. The server resolves cwd →
  // repo → token box-side (a forge token never reaches the renderer). The
  // branch chip's popover is the ONE git surface (BET-867): it is the human
  // gate (BET-794 [SH1]) before a PR is pushed/opened — the ship preview is
  // loaded, the title shown, and the explicit non-default Create button names
  // the head, base, file count and title. Create PR ships inline from the
  // popover — never auto-submitted.
  const [shipProposal, setShipProposal] = useState<{ head: string; base: string; fileCount: number; title: string; body: string } | null>(null);
  const [shipBusy, setShipBusy] = useState(false);
  const [shipError, setShipError] = useState<string | null>(null);
  // the box's secret check stopped the push: its warning, until the owner chooses
  const [shipWarning, setShipWarning] = useState<ForgeSecretCheck | null>(null);
  // BET-1537 (W9): the no-healthy-endpoint verdict's INLINE reset affordance —
  // the W8 manual reset (clear + bounded probe, result reported) for the
  // providers behind the verdict's excluded keys. The button renders only
  // while the verdict's own copy is on the send-error banner, so it can never
  // attach to a different error; the reset result replaces the banner copy.
  // (The state lives here; the callback that reads setSendError is defined
  // right after useSseBus owns that setter.)
  const [verdictReset, setVerdictReset] = useState<{ message: string; providers: string[] } | null>(null);
  const [verdictResetBusy, setVerdictResetBusy] = useState(false);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);

  // BET-925: a few seconds of "Opened #N" in the branch popover after a ship,
  // so the state swap is affirmed rather than silent. Mirrors the compaction
  // card's 2.5s hold; the timer is cleared on unmount so a late fire can never
  // write into a different session.
  const [shipJustCreated, setShipJustCreated] = useState(false);
  useEffect(() => {
    if (!shipJustCreated) return;
    const t = setTimeout(() => setShipJustCreated(false), 4000);
    return () => clearTimeout(t);
  }, [shipJustCreated]);

  // BET-418 §D: is THIS session a background job's child? A job session is
  // read-only (no composer, no cards, no model picker/fork/compact/clear); the
  // composer is replaced by ReadOnlyJobBar. The BOX decides and writes the bar's copy — WS02 server-first,
  // `delegate:job-for-session`. Re-read on mount and on every `delegate.updated`.
  // A transient failure keeps the last answer. An older box (no `chat-cards-1`)
  // has no bar to show: the session simply opens as an ordinary one.
  const jobsCapability = useBoxCapability("chat-cards-1");
  const [jobView, setJobView] = useState<DelegateJobView | null>(null);
  // Overlapping refreshes can land out of order: only the newest request may write.
  const jobViewSeq = useRef(0);
  const refreshJobView = useCallback(async () => {
    const seq = ++jobViewSeq.current;
    if (jobsCapability !== true) {
      setJobView(null);
      return;
    }
    try {
      const r = await window.api.delegateJobForSession(sessionId);
      if (seq !== jobViewSeq.current) return;
      setJobView(r.readOnly ? r.job : null);
    } catch {
      /* keep the last answer: a hiccup must not flip a known job writable */
    }
  }, [sessionId, jobsCapability]);
  useEffect(() => {
    setJobView(null);
    void refreshJobView();
    const off = window.api.onDelegateUpdated?.(() => void refreshJobView());
    return () => off?.();
  }, [refreshJobView]);
  const jobOwnership = jobView;
  // The sidebar's jobs slice (keyed by child session) still feeds the pinned job-result cards below.
  const jobs = useStore((s) => s.jobs);
  // The job's last user-visible error (a failed Stop), shown on the bar.
  const [jobBarError, setJobBarError] = useState<string | null>(null);
  useEffect(() => setJobBarError(null), [sessionId]);

  const setActive = useStore((s) => s.setActive);
  const activateWindow = useStore((s) => s.activateWindow);

  // inputRef, input state, model/plan/attachment/voice/typeahead/history state
  // now live in useComposerController (constructed below). ChatPanel reads them
  // by the same names via the controller destructure.
  // Per-child debounce timers for refetching child transcripts when their
  // expanded card is receiving SSE traffic. Keyed by childSessionId. 300ms
  // matches the parent's scheduleRefetch debounce so behavior is uniform.
  const childRefetchTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  // Unmount cleanup — clear every pending child refetch timer so a 300ms timer
  // surviving teardown can't fire fetch + setState after the panel unmounts
  // (same pattern as useTranscriptState's own splice-timer cleanup).
  useEffect(() => () => {
    for (const t of childRefetchTimers.current.values()) clearTimeout(t);
    childRefetchTimers.current.clear();
  }, []);
  // Forward-declared setSendError bridge. The composer
  // controller (useComposerController) is constructed BEFORE useSseBus — it
  // produces `submitRef`/`input`/`providerID` that useSseBus needs — yet the
  // send-error setter is OWNED by useSseBus (it is tied 1:1 with the auth-
  // reconnect banner). A stable wrapper ref breaks the cycle: the controller
  // calls the wrapper (only from callbacks — attachment upload gate, voice —
  // never during render), and useSseBus's real setter is assigned into it right
  // after useSseBus is constructed. Until then it is a harmless no-op.
  const setSendErrorRef = useRef<(v: string | null) => void>(() => {});
  const setSendErrorBridge = useCallback((v: string | null) => setSendErrorRef.current(v), []);
  // Same bridge shape for the pop-last gesture: the composer's ↑-on-empty
  // cancels the newest pending (inbox) message and puts its text back in the
  // box, but the inbox is owned by useSseBus (constructed after the
  // controller). Assigned right after useSseBus; a no-op until then.
  // Returns true IFF there was a pending item to pop — the shared controller
  // falls through to prompt history when there wasn't (an empty inbox must
  // never swallow the keypress AND steal history).
  const queuePopRef = useRef<() => boolean>(() => false);
  // Bumped after each submit so useInputHistory re-reads localStorage and the
  // freshly-persisted prompt becomes immediately cyclable (BET-257). The hook
  // can't watch localStorage on its own — we drive the re-read from here.
  const [historyEpoch, setHistoryEpoch] = useState(0);

  // BET-837 voice notes. `voiceNotes` is the session's stored notes (fetched
  // once per session, reset on session change — same lifecycle as the
  // transcript state); `pendingVoiceNote` is the not-yet-real row shown while
  // a take uploads + transcribes. The send flow (useVoice.onComplete) sets
  // both via the setters passed into the hook.
  const [voiceNotes, setVoiceNotes] = useState<VoiceNoteRecord[]>([]);
  const [pendingVoiceNote, setPendingVoiceNote] = useState<PendingVoiceNote | null>(null);

  // ===== Transcript state (extracted to useTranscriptState) =====
  // The entry-motion state is owned HERE and shared with both Transcript
  // (rendering) and useTranscriptState (whose reconcile registers canonical
  // ids against it so an optimistic placeholder's handover never replays the
  // entry "pop"). One ChatPanel instance is bound to one session, so a single
  // ref per panel is the right lifetime.
  const motionStateRef = useRef<EntryMotionState | null>(null);
  const {
    messages,
    setMessages,
    refreshing,
    setRefreshing,
    childSessionIds,
    childMessages,
    setChildMessages,
    expandedTasks,
    expandedTasksRef,
    childMessagesRef,
    isActiveRef,
    refetchOwedWhileInactive,
    applyStreamFlush,
    scheduleRefetch,
    catchUpStatus,
    catchUp,
    resetCatchUp,
    spliceMessage,
    loadEarlierChildTranscript,
    toggleTaskExpand,
    showChild,
    failedChildren,
    loadedAllRef,
    fetchOpts,
    childLoadedAllRef,
    loadingChildEarlier,
    stored,
    keepHeadRef,
    isStale,
  } = useTranscriptState({ sessionId, isActive, motionStateRef });
  // The earlier parts of this conversation. The list the transcript and its lookups read is `joined`; everything that
  // describes the session now (context, todos, running turn, naming) reads `messages`, the live part.
  const thread = useThreadParts({
    sessionId,
    enabled: !readOnlyView && !routineRun,
    transcript: { messages, stored, setMessages, loadedAllRef, keepHeadRef, isStale, scheduleRefetch },
  });
  const joined = useMemo(
    () => (thread.earlier.length === 0 ? messages : [...thread.earlier.flatMap((p) => p.messages), ...(messages ?? [])]),
    [thread.earlier, messages],
  );
  // Every session drawn here, as one primitive for effect deps.
  const partIds = [...thread.earlier.filter((p) => !p.gone).map((p) => p.sessionId), sessionId].join(",");
  const partIdsRef = useRef(partIds);
  partIdsRef.current = partIds;
  // Loaded or not: what a link may name.
  const conversationIds = [...thread.ids, sessionId].join(",");
  const conversationIdsRef = useRef(conversationIds);
  conversationIdsRef.current = conversationIds;
  const inConversation = useCallback((sid: string | null | undefined) => !!sid && conversationIdsRef.current.split(",").includes(sid), []);
  // A new live part has nothing yet for a moment; the panel only shows its loading screen before it ever had anything.
  const everLoadedRef = useRef(false);
  everLoadedRef.current ||= !!messages;

  // ===== Handoff pause (spec 2026-12-25-handoff-one-conversation.md §4) =====
  // The box says when typing is paused; the app never works it out or times it. An older box is never paused.
  // A box with `handoff-queue-1` keeps what is sent during a handoff, so nothing pauses; without it (or before that is
  // known) the composer pauses when the box says so.
  const runCapability = useBoxCapability("handoff-run-1");
  const queueCapability = useBoxCapability("handoff-queue-1");
  const paused = runCapability === true && queueCapability !== true && thread.handoff?.paused === true;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const handingOff = queueCapability === true && thread.handoff?.state === "running";
  const handingOffRef = useRef(handingOff);
  handingOffRef.current = handingOff;
  // (the box still reports `paused`, for older apps)
  const handoffBoxRow = useMemo(
    () => (queueCapability === true && thread.handoff?.paused ? { ...thread.handoff, paused: false } : thread.handoff),
    [queueCapability, thread.handoff],
  );

  // Said once each, politely: the start, the end and a failure (the row itself is not a live region).
  const [handoffNews, setHandoffNews] = useState("");
  const announcedHandoffRef = useRef<HandoffRowState["state"] | null>(null);

  // ===== Composer controller =====
  // The ONE reusable composer container — input + prompt history, typeahead,
  // voice, attachments (upload lifecycle / drop / paste / screenshots), model
  // selection / override / routing / effort / Auto, plan mode, and the trust
  // toggle. This owns the composer's INPUT half; ChatPanel keeps its own
  // send path (`submit`, below — entangled with routing / optimistic transcript /
  // compaction, none of which is composer state) and reads the controller's
  // returned state (attachments, agent mentions, the resolved model, plan). The
  // controller is constructed HERE, before useSseBus, because it produces the
  // `submitRef` / `input` / `providerID` useSseBus needs; its send-error setter
  // rides the forward-declared bridge above (assigned right after useSseBus).
  // The hold-aware submit the voice flows (take → send, voice-note retry) go
  // through; assigned from the catch-up controller below. `submitRef` stays RAW
  // for the programmatic bridges (/clear, auto-submit, quotes), which are never held.
  const voiceSubmitRef = useRef<() => void>(() => {});
  const voiceSendAloneRef = useRef<(text: string) => void>(() => {});
  const composer = useComposerController({
    voiceSubmitRef,
    voiceSendAloneRef,
    sessionId,
    conversationId,
    messages,
    // Session history is keyed by the owning tmux window (survives /clear).
    historyScope: { tmuxSession, windowIndex },
    // Attachments upload to the session's tmux project (SSH/HTTP).
    uploadProjectName: askLine ? askLine.uploadProject : tmuxSession,
    refreshing,
    paused,
    sendError: null, // read from useSseBus's own state below, not the controller
    setSendError: setSendErrorBridge,
    scheduleCount: schedules.length,
    onSchedules: () => togglePanel("schedules"),
    onSecrets: () => togglePanel("secrets"),
    onWebhooks: () => togglePanel("webhooks"),
    // Pop the newest pending (inbox) message back into the box, returning
    // whether there was one (the shared controller falls through to prompt
    // history on a miss). The inbox is owned by useSseBus (below), so the pop
    // is wired through a bridge assigned right after useSseBus.
    onQueuePop: () => queuePopRef.current(),
    isActive,
    historyEpoch,
    setPendingVoiceNote,
    setVoiceNotes,
    cwd,
    optSavingPct,
    presetLabel: routingPreset
      ? `${titleCase(routingPreset)}${routingEco >= 1 ? " · eco" : ""}`
      : undefined,
    configDefaultModel: agentDefaultModel ?? configDefaultModel,
    canStartNew,
  });
  // Destructure the pieces ChatPanel's own send path + wiring read. The
  // composer-input state now lives in the controller; these aliases keep the
  // rest of ChatPanel reading them by the same names it always used.
  const {
    input,
    setInput,
    inputRef,
    attachments,
    setAttachments,
    agentMentions,
    setAgentMentions,
    models,
    defaultModel,
    modelOverride,
    setModelOverride,
    sessionChoice,
    autoActive,
    activeModel,
    selectModel,
    applyRouted,
    routedModelRef,
    pendingAutoUserRef,
    plan,
    planOn,
    setPlanOn,
    addDroppedFiles,
    submitRef,
    commands,
    updateInputWithHistoryReset,
  } = composer;
  // `voice`, `navigateHistory`, `modelLabel`, the trust toggle and the opt-in
  // model controls are consumed only by <Composer> (via composer.composerProps),
  // so ChatPanel no longer destructures them — the controller owns their wiring.
  // Ref to opencode's slash commands so submit reads the latest without being
  // in its deps (submit is defined before `commands` is stable across renders).
  const commandsRef = useRef(commands);
  commandsRef.current = commands;

  // ===== Slash highlight + "Run in background" (v2-next Stage B) =====
  // The token is resolved against the session's own command list; the box's
  // checked state lives HERE because submit() reads it. It resets whenever the
  // box disappears (the text stopped being a valid opencode command / skill),
  // and a Manta built-in never opens the box.
  const slashToken = useMemo(
    () => parseSlashToken(input, commands, MANTA_BUILTIN_NAMES),
    [input, commands],
  );
  const [runInBackground, setRunInBackground] = useState(false);
  const backgroundBoxOpen = slashToken?.kind === "opencode";
  useEffect(() => {
    if (!backgroundBoxOpen) setRunInBackground(false);
  }, [backgroundBoxOpen]);
  // submit() reads the DERIVED value (box open AND checked/locked) through a
  // ref assigned during render, so a send in the render that just closed the
  // box can never still see a stale tick.
  const backgroundActiveRef = useRef(false);
  backgroundActiveRef.current = backgroundRequested(slashToken, runInBackground);

  // ===== Virtualized scroll (BET-679) =====
  // react-virtuoso owns the transcript scroller (see Transcript.tsx). This
  // component keeps a handle to it for the imperative scroll needs that the
  // pin machinery used to cover — submit force-pin, re-pin on reactivation,
  // and the deep-link jumps — plus a live at-bottom flag (the replacement for
  // the deleted `pinnedToBottom` ref) fed by Virtuoso's atBottomStateChange.
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  // Whether the transcript is following the tail. The REF is the source of
  // truth (imperative readers — resizeInput, the re-activation effect, the
  // growth handler in Transcript — must not wait for a render); the state is
  // its render mirror, needed only so the jump-to-latest button can appear.
  // The equality guard is load-bearing: a scroll fires this on every event and
  // an unguarded setState would re-render the panel on every scroll frame.
  //
  // This deliberately does NOT track "is the scroller at the bottom". Content
  // growing under the user must not detach them — see the header comment on
  // classifyFollowOnScroll.
  const followingRef = useRef(true);
  const [following, setFollowingState] = useState(true);
  const setFollowing = useCallback((v: boolean) => {
    if (followingRef.current === v) return;
    followingRef.current = v;
    setFollowingState(v);
  }, []);
  // The Virtuoso scroll container, captured by Transcript via Virtuoso's
  // `scrollerRef` prop. Same ownership pattern as loadedAllRef / motionStateRef.
  const scrollerElRef = useRef<HTMLElement | null>(null);
  // Set by submit(), consumed by the force-tail effect below. Submit cannot
  // scroll inline: the optimistic row it just queued is not committed yet, so
  // `index: "LAST"` would resolve to the PREVIOUS last message.
  const forceTailRef = useRef(false);
  // Canceller for the in-flight message-flash wait (BET-805). Held across
  // `flashMessageRow` calls so a pending wait from a previous jump can be
  // cancelled before starting a new one, and cleared in the session-change
  // cleanup so a wait can't fire against a transcript the user has left.
  const messageFlashCancelRef = useRef<(() => void) | null>(null);
  // The ONE way this panel scrolls the transcript to its tail. Every caller
  // goes through here: submit's force-pin, the question-card reveal, the
  // composer-resize rescue, the re-activation re-pin and the jump-to-latest
  // button. The follow state is set eagerly here rather than waiting for any
  // async signal, so the growth handler and the rescues agree with the scroll
  // we just asked for.
  const scrollToTail = useCallback(() => {
    setFollowing(true);
    scrollElementToTail(scrollerElRef.current);
  }, [setFollowing]);
  // Mirror of `messages` for event listeners (deep-link jumps) that need the
  // current list without re-registering on every message update.
  const messagesRef = useRef(joined);
  messagesRef.current = joined;
  // Filled by Transcript: message id → the VISIBLE row that draws it. A message
  // id is not always a row id — tool-only messages absorbed into a run have no
  // row of their own, and Virtuoso's indices count visible rows only.
  const rowLocatorRef = useRef<((messageId: string) => RowLocation | null) | null>(null);
  // Scrolls to the row that draws `messageId` and returns that row's message id
  // (the one to flash), or null when the message isn't in the loaded transcript.
  // `reveal` is for a jump TO a message (search, artifacts): a message folded into
  // a background block opens its block and row first, and the id returned is the
  // message's own (a closed block draws no reply to land on). Restoring a scroll
  // position (topics) leaves folded blocks as the user left them.
  const jumpToMessage = useCallback((messageId: string, behavior: "smooth" | "auto", reveal: boolean): { rowId: string; revealed: boolean } | null => {
    const located = rowLocatorRef.current?.(messageId) ?? null;
    // No locator yet (Transcript hasn't rendered): the full-list index is the
    // old behaviour, right whenever nothing has been absorbed.
    const idx = located
      ? located.index
      : (messagesRef.current ?? []).findIndex((m) => m.info.id === messageId);
    if (idx < 0) return null;
    const revealedId = reveal ? (located?.reveal?.() ?? null) : null;
    // Detach EXPLICITLY. A jump to an old row is a deliberate "take me there",
    // so the next streamed chunk must not yank the user back to the tail — and
    // it can no longer detach itself as a side effect, because the follow state
    // now only listens to user gestures (see classifyFollowOnScroll). Landing
    // near the bottom re-attaches on its own via the scroll listener.
    setFollowing(false);
    virtuosoRef.current?.scrollToIndex({ index: idx, align: "center", behavior });
    return { rowId: revealedId ?? located?.rowId ?? messageId, revealed: revealedId !== null };
  }, [setFollowing]);
  const scrollToMessage = useCallback((messageId: string, behavior: "smooth" | "auto" = "smooth"): string | null => jumpToMessage(messageId, behavior, false)?.rowId ?? null, [jumpToMessage]);

  // ===== Boundary-routing refs (submit reads these; owned by ChatPanel) =====
  // The per-session model override, Auto flag, routed pill state, applyRouted,
  // routedModelRef and pendingAutoUserRef now live in useComposerController
  // (above) — they are composer state. The refs
  // BELOW are ChatPanel's OWN routing bookkeeping (boundary detection facts fed
  // into routingBoundary.mjs); they are NOT composer state and stay here.
  //
  // The incumbent provider's health as LAST REPORTED BY THE BOX (routing:choose
  // returns it). Kept as a ref so crossesBoundary can read whether the
  // incumbent is still available BEFORE the next routing:choose round trip.
  const incumbentHealthRef = useRef<boolean>(true);
  // The agent the PREVIOUS turn ran as — drives the agent-changed boundary.
  const lastAgentRef = useRef<string | undefined>(undefined);
  // A compaction completed since the last submit (cache is gone → re-deciding
  // is free). Latched from the compaction card, cleared on the next turn.
  const justCompactedRef = useRef(false);
  // Ref mirror of latestTokens (set below) so submit reads the CURRENT context
  // size without re-creating the callback on every stream update.
  const latestTokensRef = useRef<TokenUsage | null>(null);
  // Honesty sync from useSseBus: opencode's OWN agent switches (plan_enter /
  // plan_exit / agent.switched) drive the controller's plan flag so the chip
  // never lies about the agent the next turn will run as. writePlanSaved persists
  // so a re-mount seeds right. (The controller owns planOn; this writes into it.)
  const syncPlan = useCallback((next: boolean) => {
    setPlanOn(next);
    writePlanSaved(sessionId, next);
  }, [sessionId, setPlanOn]);

  // ===== SSE bus state (extracted to useSseBus) =====
  const {
    running,
    setRunning,
    sendError,
    setSendError,
    authReconnect,
    openAuthReconnect,
    inboxItems,
    refreshInbox,
    permissions,
    setPermissions,
    questions,
    setQuestions,
    stepTokens,
    contextPayload,
    cachePayload,
    todosDismissed,
    setTodosDismissed,
    liveTodos,
    branch,
    refreshBranch,
    liveChildStatus,
    commandByMessageId,
    finishByMessageId,
    retryInfo,
    compactionState,
    compactionNotice,
    rejectPendingQuestions,
    refreshPermissions,
    refreshQuestions,
    transcriptLoadError,
    retryTranscriptLoad,
  } = useSseBus({
    sessionId,
    cwd,
    setMessages,
    setRefreshing,
    scheduleRefetch,
    fetchOpts,
    spliceMessage,
    scheduleChildRefetch: (childId: string) => {
      // Per-child debounced refetch — called when a known child's
      // message.part.* event arrives while its TaskBody is expanded.
      const existing = childRefetchTimers.current.get(childId);
      if (existing) clearTimeout(existing);
      const t = setTimeout(() => {
        childRefetchTimers.current.delete(childId);
        opencodeMessagesTracked(childId, { view: true })
          .then((m) => {
            setChildMessages((prev) => {
              const next = new Map(prev);
              next.set(childId, m);
              return next;
            });
          })
          .catch(() => { /* non-fatal */ });
      }, 300);
      childRefetchTimers.current.set(childId, t);
    },
    childSessionIds,
    childMessagesRef,
    expandedTasksRef,
    childRefetchTimers,
    isActiveRef,
    refetchOwedWhileInactive,
    applyStreamFlush,
    setPlanOn: syncPlan,
  });

  // BET-1537 (W9): the verdict's inline reset — the W8 manual reset (clear +
  // bounded probe, result reported) for the providers behind the excluded
  // keys. Defined AFTER useSseBus so setSendError is in scope.
  const resetVerdictHealth = useCallback(async () => {
    const targets = verdictReset?.providers ?? [];
    if (targets.length === 0 || verdictResetBusy) return;
    setVerdictResetBusy(true);
    const results: string[] = [];
    for (const providerID of targets) {
      try {
        const r = await window.api.accountsRetry(providerID);
        results.push(`${providerID}: ${r?.message ?? (r?.ok ? "reset, probe passed" : "reset failed")}`);
      } catch (e) {
        results.push(`${providerID}: ${e instanceof Error ? e.message : "reset failed"}`);
      }
    }
    setVerdictResetBusy(false);
    setVerdictReset(null);
    setSendError(`Health reset — ${results.join(" · ")}. Try sending again, or pick a model.`);
  }, [verdictReset, verdictResetBusy, setSendError]);

  // ===== Auto-handoff (spec 2026-10-26-auto-handoff.md) =====
  // Pinned cards, the successor chrome, Previous sessions, the §6.4 pane switch
  // and the §7/§8 draft + composer carry-over all live in the hook; the composer
  // is handed over through a ref so the listeners never re-subscribe per keystroke.
  const handoff = useHandoffPanel({
    sessionId,
    cwd,
    enabled: !readOnlyView,
    interactive: !jobOwnership,
    sessionChoice,
    setSendError,
    boxRow: handoffBoxRow,
  });
  const handoffRef = useRef(handoff);
  handoffRef.current = handoff;
  useEffect(() => {
    const news = handoffAnnouncement(announcedHandoffRef.current, handoff.row, !!inputRef.current?.value.trim(), queueCapability !== true);
    announcedHandoffRef.current = handoff.row?.state ?? null;
    if (news !== null) setHandoffNews(news);
  }, [handoff.row, inputRef, queueCapability]);
  // The model and plan choice follow the conversation into its new session (never over a choice that one already has).
  const prefsRef = useRef({ sid: sessionId, choice: sessionChoice });
  useLayoutEffect(() => {
    const prev = prefsRef.current;
    if (prev.sid !== sessionId && !readSessionAuto(sessionId) && !sessionBoxSelection(sessionId)) {
      copySessionPrefs(prev.sid, sessionId, prev.choice);
    }
    prefsRef.current = { sid: sessionId, choice: sessionChoice };
  }, [sessionId, sessionChoice]);
  // The nested read-only view of a previous session (and a background job's
  // session) shows history only: no cards, no composer, no session menu.
  const viewOnly = !!jobOwnership || !!readOnlyView;

  // ===== Pending messages (V2 inbox) =====
  // Two client-side adjustments to the box's list, both about messages THIS
  // panel sent:
  //   - a message sent into a running turn shows in the card AT ONCE, marked
  //     "sending…", instead of after the round trip (which is long enough to
  //     look like the send did nothing). It is replaced by the box's own row
  //     (same id) when that arrives, or simply goes once the send settled;
  //   - an IDLE send also passes through the box's inbox for a moment before it
  //     starts its turn. It is already shown as the optimistic transcript row,
  //     so the inbox items that appear around an idle send are not shown in the
  //     card (no "pending" flash on an ordinary send).
  const [localPending, setLocalPending] = useState<Array<PendingCardItem & { settledAt?: number }>>([]);
  const [idleHiddenIds, setIdleHiddenIds] = useState<ReadonlySet<string>>(() => new Set());
  // Delayed updates started outside their own effect; cleared with the panel so none fires into an unmounted tree.
  const lingerTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const timers = lingerTimersRef.current;
    return () => {
      for (const id of timers) clearTimeout(id);
      timers.clear();
    };
  }, []);
  const idleSendWindowRef = useRef<{ known: Set<string>; until: number } | null>(null);
  const inboxItemsRef = useRef<OpencodeInboxItem[]>([]);
  const localPendingRef = useRef(localPending);
  localPendingRef.current = localPending;
  inboxItemsRef.current = inboxItems;

  // Reconcile both adjustments with every new inbox list.
  useEffect(() => {
    const win = idleSendWindowRef.current;
    if (win && Date.now() <= win.until) {
      const mine = new Set(localPendingRef.current.map((l) => l.id));
      const fresh = inboxItems.filter((i) => !win.known.has(i.id) && !mine.has(i.id)).map((i) => i.id);
      if (fresh.length > 0) {
        for (const id of fresh) win.known.add(id);
        setIdleHiddenIds((prev) => new Set([...prev, ...fresh]));
        // Never hidden for long: an item still pending after this really is
        // waiting, and the card should say so.
        const lingerTimers = lingerTimersRef.current;
        const hideId = setTimeout(() => {
          lingerTimers.delete(hideId);
          setIdleHiddenIds((prev) => {
            const next = new Set(prev);
            for (const id of fresh) next.delete(id);
            return next;
          });
        }, IDLE_SEND_HIDE_MS);
        lingerTimers.add(hideId);
      }
    }
    // A sent row the box now lists itself (same id) has done its job; a sent
    // slash-command row (whose message id the box mints) goes with the first
    // list that follows its send.
    setLocalPending((prev) => {
      const ids = new Set(inboxItems.map((i) => i.id));
      const next = prev.filter((l) => !(l.settledAt != null && (ids.has(l.id) || l.id.startsWith("local-"))));
      return next.length === prev.length ? prev : next;
    });
  }, [inboxItems]);

  // The card's rows: the box's list (minus an idle send's transient items),
  // then this panel's messages still on their way.
  const cardItems = useMemo<PendingCardItem[]>(() => {
    const real = idleHiddenIds.size > 0 ? inboxItems.filter((i) => !idleHiddenIds.has(i.id)) : inboxItems;
    if (localPending.length === 0) return real;
    const realIds = new Set(inboxItems.map((i) => i.id));
    return [
      ...real,
      ...localPending.filter((l) => !realIds.has(l.id)).map(({ settledAt: _s, ...l }) => l),
    ];
  }, [inboxItems, idleHiddenIds, localPending]);
  // A message shows in the transcript OR in the card, never both: the
  // transcript drops the user rows the card is displaying (an optimistic row
  // carries its message's final id; a canonical row of a still-pending message
  // is listed by the box too). While an idle send's item is hidden from the
  // card the transcript keeps showing it.
  const shownMessages = useMemo(
    () => hideCardPendingRows(messages, new Set(cardItems.map((i) => i.id))),
    [messages, cardItems],
  );
  // One action in flight per row: cancel (×, ↑ edit last) and the delivery
  // change (Send now / Wait) share the busy set, so a row's controls are all
  // disabled while any of them is awaiting the box.
  const [inboxBusyIds, setInboxBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const rowBusyRef = useRef<Set<string>>(new Set());
  const markRowBusy = useCallback((id: string, busy: boolean) => {
    if (busy) rowBusyRef.current.add(id);
    else rowBusyRef.current.delete(id);
    setInboxBusyIds(new Set(rowBusyRef.current));
  }, []);

  // The box words every inbox outcome (src/server/inboxCopy.mjs, WS02 server-first)
  // and decides what may go back into the composer, so the renderer keeps no
  // classification of its own. An older box (no `chat-cards-1`) can answer
  // `unknown` with no sentence at all — silent — so every inbox action is gated
  // on the capability instead: disabled, with "Update your box to use this" once
  // the box has answered, and nothing at all while it has not (null).
  const inboxCapability = useBoxCapability("chat-cards-1");
  const inboxActionsEnabled = inboxCapability === true;
  const inboxGateNote = inboxCapability === false ? UPDATE_BOX_NOTE_TEXT : null;
  const inboxActionsEnabledRef = useRef(inboxActionsEnabled);
  inboxActionsEnabledRef.current = inboxActionsEnabled;

  // Cancel one pending message (K4) and report EVERY outcome. Never rejects.
  // `restore` = the pop-last gesture: on `cancelled` the box hands the text back
  // (`restoreText`) and it goes into the composer. The row × just removes the
  // message (the row vanishing is its confirmation) but still reports
  // `delivered` / `unknown`.
  const cancelInboxItem = useCallback(async (item: OpencodeInboxItem, restore: boolean) => {
    if (!inboxActionsEnabledRef.current) return;
    if (rowBusyRef.current.has(item.id)) return;
    markRowBusy(item.id, true);
    try {
      const result = await window.api.opencodeInboxCancel({ sessionId, id: item.id, restore });
      if (result?.error) setSendError(result.error);
      if (result?.notice) useStore.getState().setSystemNotice(result.notice);
      if (typeof result?.restoreText === "string") {
        const text = result.restoreText;
        setInput(text);
        requestAnimationFrame(() => {
          const el = inputRef.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(text.length, text.length);
        });
      }
      // `delivered` / `unknown` mean the list may be stale; the frame for a
      // real change already arrived, so this is just a cheap reconcile.
      if (result?.outcome !== "cancelled") refreshInbox();
    } catch (e) {
      setSendError(`Couldn't cancel the pending message: ${String((e as Error)?.message ?? e)}`);
    } finally {
      markRowBusy(item.id, false);
    }
  }, [sessionId, setSendError, setInput, inputRef, refreshInbox, markRowBusy]);

  // Send now / Wait (N1): flip one pending message between Now (steer) and
  // After this turn (queue). Reports EVERY outcome; never rejects. `changed`
  // needs nothing more — the next inbox frame flips the badge.
  const changeInboxDelivery = useCallback(async (item: OpencodeInboxItem, delivery: "steer" | "queue") => {
    if (!inboxActionsEnabledRef.current) return;
    if (rowBusyRef.current.has(item.id)) return;
    markRowBusy(item.id, true);
    try {
      const result = await window.api.opencodeInboxSetDelivery({ sessionId, id: item.id, delivery });
      if (result?.error) setSendError(result.error);
      if (result?.notice) useStore.getState().setSystemNotice(result.notice);
      if (result?.outcome !== "changed") refreshInbox();
    } catch (e) {
      setSendError(`Couldn't change the pending message: ${String((e as Error)?.message ?? e)}`);
    } finally {
      markRowBusy(item.id, false);
    }
  }, [sessionId, setSendError, refreshInbox, markRowBusy]);
  const sendInboxNow = useCallback((item: OpencodeInboxItem) => void changeInboxDelivery(item, "steer"), [changeInboxDelivery]);
  const waitInboxItem = useCallback((item: OpencodeInboxItem) => void changeInboxDelivery(item, "queue"), [changeInboxDelivery]);
  const cancelInboxRow = useCallback((item: OpencodeInboxItem) => void cancelInboxItem(item, false), [cancelInboxItem]);

  // Assign the composer controller's forward-declared bridges now that useSseBus
  // has produced their real targets (setSendError, the pending-message inbox).
  // The controller (constructed above, before useSseBus) reaches these ONLY from
  // callbacks, so wiring them here — not during the controller's render — is
  // race-free.
  setSendErrorRef.current = setSendError;
  // ↑ edit last (the empty-composer gesture AND the card's header button): the
  // newest pending message that isn't already being acted on goes back into the
  // composer. Nothing pending → report the miss so the shared gesture falls
  // through to prompt history instead of silently eating the keypress.
  const editLastInboxItem = useCallback((): boolean => {
    // Gated like every inbox action: false lets the ↑ key fall through to prompt history.
    if (!inboxActionsEnabledRef.current) return false;
    const last = [...inboxItems].reverse().find((i) => !rowBusyRef.current.has(i.id));
    if (!last) return false;
    void cancelInboxItem(last, true); // reports every branch itself, never rejects
    return true;
  }, [inboxItems, cancelInboxItem]);
  queuePopRef.current = editLastInboxItem;

  // BET-1248: latch a completed compaction into `justCompactedRef` so the
  // NEXT submit re-evaluates routing at the (now free) compacted boundary. The
  // compaction card clears itself ~2.5s later; latching keeps the boundary
  // valid for the next turn regardless of how fast the user reacts.
  useEffect(() => {
    if (compactionState?.phase === "done") justCompactedRef.current = true;
  }, [compactionState]);

  // Manual dismiss of the pinned todo card — the user's escape hatch for a
  // stale list that's non-terminal. Mirrors the auto-dismiss path in submit().
  // Stable identity so it doesn't defeat ActiveTodos' React.memo.
  const dismissTodos = useCallback(() => setTodosDismissed(true), [setTodosDismissed]);

  // Background-job approval decisions. `approvalDecisionsRef` holds ONLY
  // in-flight decisions and unconfirmed-failure retry snapshots (deleted on a
  // confirmed outcome). `approvalEpochRef` is bumped on every press and every
  // completion so a poll issued before either discards its (stale) result;
  // `approvalGenRef` is bumped on every setup/cleanup of the poll effect
  // (session, activity, trust mode, unmount) so a late completion never
  // restores a card into a panel that has since gone away.
  const approvalDecisionsRef = useRef<Map<string, ApprovalDecisionState>>(new Map());
  const approvalEpochRef = useRef(0);
  const approvalGenRef = useRef(0);
  useEffect(() => {
    approvalGenRef.current++;
    setPendingApproval(null);
    if (chatAutoAllowApproval) return () => { approvalGenRef.current++; }; // trust mode → server never requests approval
    if (!isActive) return () => { approvalGenRef.current++; }; // hidden panel — stop polling; refire once on reactivation
    let cancelled = false;
    const poll = async () => {
      const epoch = approvalEpochRef.current;
      try {
        const polled = await window.api.delegatePendingApprovals(sessionId);
        if (cancelled || epoch !== approvalEpochRef.current || !Array.isArray(polled)) return;
        const decisions = approvalDecisionsRef.current;
        // The box no longer lists a retryable approval → nothing left to retry.
        for (const [id, d] of decisions) {
          if (d.state === "retry" && !polled.some((a) => a.id === id)) decisions.delete(id);
        }
        setPendingApproval((current) => nextPendingApproval({ current, polled, decisions }));
      } catch { /* non-fatal: the next tick retries */ }
    };
    void poll();
    const t = setInterval(poll, 3000);
    return () => { cancelled = true; clearInterval(t); approvalGenRef.current++; };
  }, [sessionId, chatAutoAllowApproval, isActive]);

  // One press on the approval card: hide it, run the decision, report the
  // outcome. Synchronous in-flight guard (a second press / the poll cannot act
  // on the same approval), snapshot of the submitted rules, restore on an
  // unconfirmed failure only into the still-live panel.
  const decideApproval = useCallback((kind: ApprovalDecisionKind, approval: DelegateApproval, tools: DelegateApprovalTool[]) => {
    const decisions = approvalDecisionsRef.current;
    if (decisions.get(approval.id)?.state === "inflight") return;
    const snapshot = copyTools(tools);
    const gen = approvalGenRef.current;
    decisions.set(approval.id, { state: "inflight" });
    approvalEpochRef.current++;
    setApprovalError(null);
    setPendingApproval(null);
    // The box's message when it refuses the submitted rules (`{ok:false, error}`):
    // the approval is still pending there, so the card comes back carrying it.
    let refusal: string | null = null;
    void settleApprovalDecision(kind, async () => {
      if (kind === "decline") return window.api.delegateDecline(approval.id);
      const reply = await window.api.delegateApprove(approval.id, snapshot);
      if (reply && reply.ok === false && reply.error) refusal = reply.error;
      return reply;
    }).then((outcome) => {
      approvalEpochRef.current++;
      if (outcome !== "unconfirmed" && outcome !== "refused") {
        decisions.delete(approval.id);
        return;
      }
      decisions.set(approval.id, { state: "retry", tools: snapshot });
      if (gen !== approvalGenRef.current) return;
      if (outcome === "refused") setApprovalError(refusal);
      else if (kind === "approve") setApprovalError("Couldn't reach your box — try again");
      setPendingApproval((cur) => cur ?? { ...approval, tools: copyTools(snapshot) });
    });
  }, []);


  // ===== ChatPanel-own state (not extracted to hooks) =====
  const [error, setError] = useState<string | null>(null);
  const [showThinking, setShowThinking] = useState(false);
  // `models` / `defaultModel` (the box-level catalog), `attachments` and
  // `agentMentions` now come from useComposerController (destructured above).
  // Ephemeral system notice (e.g. /help output). Lives in the store so the
  // App-level global toast host (BET-723) renders it over every pane type.
  // Cleared on dismiss or on next session change.
  const setSystemNotice = useStore((s) => s.setSystemNotice);
  // Whether the panel is currently being dragged over with files (for the
  // big "drop to attach" overlay).
  const [dragHover, setDragHover] = useState(false);
  // dragenter/dragleave fire for EVERY nested element the pointer crosses, so
  // a naive leave clears the overlay mid-hover. Count depth (same pattern as
  // the terminal's onDragEnter/onDragLeave) and only clear at zero — a
  // `currentTarget === target` check never fires because dragleave's target is
  // always the deepest child, not the container.
  const dragDepth = useRef(0);
  // Ref mirror of the child-status map so `toggleTaskExpand` can read
  // current values synchronously without taking them as deps.
  const liveChildStatusRef = useRef<Map<string, "running" | "idle">>(new Map());
  useEffect(() => {
    liveChildStatusRef.current = liveChildStatus;
  }, [liveChildStatus]);
  // Compaction clear timer is owned by useSseBus.

  // ChatPanel's own per-session resets (the hooks own theirs): the load error and the routing bookkeeping.
  useEffect(() => {
    setError(null);
    incumbentHealthRef.current = true;
  }, [sessionId, cwd]);
  // Per CONVERSATION: a handoff must not wipe a drag in progress, a /help notice or a take still uploading.
  useEffect(() => {
    setSystemNotice(null);
    setDragHover(false);
    dragDepth.current = 0;
    setVoiceNotes([]);
    setPendingVoiceNote(null);
    return () => {
      // Cancel a pending message-flash wait so it can't fire against a transcript the user has left.
      messageFlashCancelRef.current?.();
      messageFlashCancelRef.current = null;
    };
  }, [conversationId]);
  // BET-837: voice notes are stored per session (metadata only — audio rides the REST GET on demand): each part's are
  // read once it is on screen and added to the ones already held.
  const notesReadRef = useRef(new Set<string>());
  useEffect(() => {
    for (const sid of partIds.split(",")) {
      if (notesReadRef.current.has(sid)) continue;
      notesReadRef.current.add(sid);
      window.api
        .voiceListNotes(sid)
        .then((notes) => {
          if (!Array.isArray(notes)) return;
          setVoiceNotes((held) => [...held, ...notes.filter((n) => !held.some((h) => h.id === n.id))]);
        })
        .catch(() => notesReadRef.current.delete(sid) /* non-fatal — voice notes are ambient */);
    }
  }, [partIds]);

  // BET-789: forge read path, consumed by SessionHeader. Refreshed on the SAME
  // timer as the branch indicator (the issue forbids a second poll — a second
  // timer for the same question is a duplicate code path). Nothing in this
  // state renders chrome by itself: no PR / no checks → the checks chip is not
  // registered; forge connected or not a forge origin → no connect offer.
  const [forge, setForge] = useState<{
    connected: boolean;
    kind: string | null;
    pr: PullRequest | null;
    checks: ForgeCheckRun[];
    branch: string | null;
    base: string | null;
    aheadCount: number | null;
    // The box's render-ready view of the PR read (WS05); null until the first
    // read, and for a box that doesn't send one (`viewMissing`).
    view: ForgePullRequestView | null;
    viewMissing: boolean;
  }>({ connected: false, kind: null, pr: null, checks: [], branch: null, base: null, aheadCount: null, view: null, viewMissing: false });
  const prViewCapability = useBoxCapability("forge-pr-view-1");
  const refreshForge = useCallback(async (cwdArg: string) => {
    try {
      const [status, prResult] = await Promise.all([
        window.api.forgeStatus(),
        window.api.forgePullRequest({ cwd: cwdArg }),
      ]);
      setForge({
        // `status` is a union; both variants carry `connected`.
        connected: status.connected,
        // The origin is a recognised forge whenever the read path got far
        // enough to classify it: "not_connected" is recognised-but-unauth'd
        // (exactly the connect-offer trigger), "no_forge" is not a forge at
        // all. github is the only adapter today.
        kind: prResult.error !== "no_forge" ? "github" : null,
        pr: prResult.pr,
        checks: prResult.checks ?? [],
        branch: prResult.branch ?? null,
        base: prResult.base ?? null,
        aheadCount: prResult.aheadCount ?? null,
        view: prResult.view ?? null,
        viewMissing: prResult.view === undefined,
      });
    } catch {
      // non-fatal — the forge read path is best-effort; keep last-known.
    }
  }, []);

  // Fetch the ship preview once (the branch popover's no-PR state shows
  // Base / Changes). Click-only surface ⇒ fetched on popover open, never
  // polled, and not re-fetched if already loaded for this cwd. The session's
  // selected model + sessionId ride along (BET-893) so the box can generate
  // the title/body with that model, out of band.
  const ensureShipPreview = useCallback(async () => {
    if (!cwd) return;
    setShipError(null);
    if (shipProposal) return;
    try {
      const prev = await window.api.forgeShipPreview({
        cwd,
        ...(modelOverride ? { model: { providerID: modelOverride.providerID, modelID: modelOverride.modelID }, sessionId } : {}),
      });
      if (prev.ok) {
        // BET-925: fall back to the head branch name when the box is still
        // drafting (or returned an empty) title, so the Create button can never
        // enable on an empty title.
        setShipProposal({ head: prev.head, base: prev.base, fileCount: prev.fileCount, title: prev.title || prev.head, body: prev.body ?? "" });
      } else {
        setShipProposal(null);
        setShipError(prev.message ?? prev.error);
      }
    } catch (e) {
      setShipProposal(null);
      setShipError(e instanceof Error ? e.message : "could not prepare the pull request");
    }
  }, [cwd, shipProposal, modelOverride, sessionId]);

  // Confirm → push + create, inline from the branch popover (BET-925). Only
  // reached after the human confirms the popover's Create button. The
  // title/body come from shipProposal (the box's preview, already resolved).
  // On success it writes the PR straight into local forge state so the popover
  // swaps to the PR state in the same tick (no flicker through the ready
  // state), opens the PR in the browser, then refreshes checks/mergeability.
  const confirmShip = useCallback(async (pushAnywaySha?: string) => {
    if (!cwd) return;
    const { title, body } = shipProposal ?? { title: "", body: "" };
    setShipBusy(true);
    setShipError(null);
    try {
      const res = await window.api.forgeShip({ cwd, title, body, ...(pushAnywaySha ? { pushAnywaySha } : {}) });
      if (res.ok) {
        // Swap the popover to the PR state in the same tick the write returns —
        // waiting for the next forge poll would flash the ready state back.
        // refreshForge then reconciles checks / mergeability.
        setForge((f) => ({ ...f, pr: res.pr }));
        setShipProposal(null);
        setShipJustCreated(true);
        if (res.url) void window.api.openExternal(res.url);
        void refreshForge(cwd);
      } else if (res.secretCheck) {
        setShipWarning(res.secretCheck);
      } else {
        setShipError(res.message ?? res.error);
      }
    } catch (e) {
      setShipError(e instanceof Error ? e.message : "ship failed");
    } finally {
      setShipBusy(false);
    }
  }, [cwd, shipProposal, refreshForge]);

  // Merge the shown PR, ALWAYS with the head SHA the user approved.
  const doMerge = useCallback(async () => {
    const pr = forge.pr;
    if (!pr || !cwd) return;
    setMergeBusy(true);
    setMergeError(null);
    try {
      const res = await window.api.forgeMerge({ cwd, number: pr.number, method: "merge", sha: pr.headSha });
      if (res.ok) {
        void refreshForge(cwd);
      } else {
        // The box's sentence (it also covers `blocked`); an older box sends only
        // the raw error.
        setMergeError(res.message ?? res.error);
      }
    } catch (e) {
      setMergeError(e instanceof Error ? e.message : "merge failed");
    } finally {
      setMergeBusy(false);
    }
  }, [cwd, forge.pr, refreshForge]);

  // BET-789: dismiss the "Connect GitHub…" offer permanently, per-box. Mirror
  // of AppConfig.forgeConnectOfferDismissed, written through the generic
  // configUpdate channel (no new RPC). Optimistic store write so the offer
  // disappears immediately; the config write persists it across restarts.
  const dismissForgeConnect = useCallback(async () => {
    useStore.setState({ forgeConnectOfferDismissed: true });
    try {
      await window.api.configUpdate({ forgeConnectOfferDismissed: true });
    } catch {
      // persistent across restarts is best-effort; the optimistic hide stands.
    }
  }, []);

  // BET-943: the ConnectOffer's "Connect" chip opens the device-code modal.
  // The modal stays MOUNTED and gated by this flag (that is how `Modal` plays
  // its exit animation). onConnected closes it and re-reads forgeStatus so the
  // offer disappears and the checks/PR chips appear — no second refresh path.
  const [connectGithubOpen, setConnectGithubOpen] = useState(false);
  const openConnectGithub = useCallback(() => setConnectGithubOpen(true), []);

  // Branch indicator: poll every 5s while this session is visible. Gated on
  // isActive — hidden panels stop polling; the effect re-fires (one
  // refreshBranch on entry) when isActive flips back on.
  useEffect(() => {
    if (!isActive) return;
    refreshBranch(cwd);
    void refreshForge(cwd);
    const branchPoll = setInterval(() => {
      refreshBranch(cwd);
      void refreshForge(cwd);
    }, 5000);
    return () => clearInterval(branchPoll);
  }, [cwd, refreshBranch, isActive, refreshForge]);

  // Ctrl+O toggles reasoning visibility. Matches Claude Code's TUI keybind.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "o" || e.key === "O")) {
        e.preventDefault();
        setShowThinking((v) => !v);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // Scroll the transcript to a message row and flash it (BET-660 treatment).
  // Returns false when the message isn't in the loaded transcript yet so
  // callers can retry later (e.g. the ⌘F cross-conversation jump, where the
  // window has just been activated and its transcript is still streaming in).
  // scrollToMessage scrolls via Virtuoso's scrollToIndex; the target row may
  // not be in the DOM until Virtuoso renders it, so flashMessageRow polls for
  // it (a frame or two later for the smooth scroll) instead of flashing on a
  // single immediate lookup.
  const scrollFlashMessage = useCallback(
    (messageId: string, query?: string): boolean => {
      // Flash the row that DRAWS the message, which for a tool-only message
      // absorbed into a run is the run's owner, not the message itself.
      const jumped = jumpToMessage(messageId, "smooth", true);
      // Cancel any pending wait from a previous jump so it can't flash against
      // a row the user has already scrolled past or a transcript they've left.
      messageFlashCancelRef.current?.();
      // A block opened by this jump has not drawn its content yet: the flash (and the search highlight painted into it) waits for that render.
      messageFlashCancelRef.current = flashMessageRow(jumped?.rowId ?? messageId, document, query, { afterRender: jumped?.revealed === true });
      // "Loaded" is judged against the FULL list, not the visible one: the ⌘F
      // cross-session retry keys off this, and an absorbed message is loaded.
      return (messagesRef.current ?? []).some((m) => m.info.id === messageId);
    },
    [jumpToMessage],
  );

  // Work modes: the task panel's "Show where it started" (A6.3): scroll to the message the task began from and ring it for 2.4 s. A message older than what is loaded is said, not skipped.
  useShowWhereScroll({
    sessionIds: conversationIds,
    load: thread.loadUntil,
    loaded: messages != null,
    active: isActive,
    jump: (messageId) => jumpToMessage(messageId, "smooth", true),
    onMissing: () => pushAppToast({ tone: "error", message: "Couldn’t find where that task started: that message is older than what is loaded here. Use “Load earlier messages” at the top, then try again." }),
  });

  // Jump-to-message bridge (⌘F search in the same conversation). Scrolls the transcript
  // to the row with the messageId and flashes it for ~1.2s.
  useEffect(() => {
    const onScrollToMessage = (e: Event) => {
      const detail = (e as CustomEvent).detail as
        | { sessionId?: string; messageId?: string; query?: string }
        | undefined;
      if (!inConversation(detail?.sessionId) || !detail?.messageId) return;
      const { messageId, query } = detail;
      if (!scrollFlashMessage(messageId, query)) jumpToLoaded.current(messageId, query);
    };
    window.addEventListener("manta-scroll-to-message", onScrollToMessage);
    return () => window.removeEventListener("manta-scroll-to-message", onScrollToMessage);
  }, [inConversation, scrollFlashMessage]);

  // A jump to a message of an earlier part: load parts until it is there, then scroll to it.
  const [soughtMessage, setSoughtMessage] = useState<{ messageId: string; query?: string } | null>(null);
  const threadRef = useRef(thread);
  threadRef.current = thread;
  const jumpToLoaded = useRef((_messageId: string, _query?: string) => {});
  jumpToLoaded.current = (messageId, query) => {
    void threadRef.current.loadUntil(messageId).then((found) => {
      if (found) setSoughtMessage({ messageId, query });
      else pushAppToast({ tone: "error", message: "Couldn’t find that message." });
    });
  };
  useEffect(() => {
    if (soughtMessage && scrollFlashMessage(soughtMessage.messageId, soughtMessage.query)) setSoughtMessage(null);
  }, [soughtMessage, joined, scrollFlashMessage]);

  // ⌘F cross-conversation jump: consume the pending scroll target once this
  // session's transcript has rendered the row. Same pre-mount-bridge pattern
  // as __mantaScrollQuestionSession above — the search palette can't dispatch
  // an event at a panel that hasn't loaded its messages yet. Re-runs on every
  // messages commit until the row exists, then clears the global.
  useEffect(() => {
    const w = window as PendingScrollWin;
    const pending = w.__mantaPendingMessageScroll;
    if (!pending || messages == null) return;
    // A hit may be in an earlier part, which may not be listed yet.
    const here = inConversation(pending.sessionId) || pending.liveSessionId === sessionId;
    if (!here) return;
    if (scrollFlashMessage(pending.messageId, pending.query)) {
      w.__mantaPendingMessageScroll = null;
    } else if (pending.sessionId !== sessionId) {
      w.__mantaPendingMessageScroll = null;
      jumpToLoaded.current(pending.messageId, pending.query);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, sessionId, isActive]);

  // Mobile keyboard-bar → /clear bridge (BET-259). The KeyboardBar's
  // `clear` key already showed the user a confirm; this listener hands the
  // clear to ChatPanel's existing /clear builtin path so optimistic-message
  // cleanup and model-override carry-over to the new session behave exactly
  // like a typed `/clear`. The submit is deferred via setTimeout(…, 0) so the
  // setInput("/clear") re-render commits first — calling submit() in the
  // same tick would read the stale input closure. Don't call
  // opencodeClearSession directly; the builtin path in submit() owns the
  // model-carry-over.
  useEffect(() => {
    const onRunClear = (e: Event) => {
      const detail = (e as CustomEvent).detail as { sessionId?: string } | undefined;
      if (detail?.sessionId !== sessionId) return;
      // Paused, the draft can't be borrowed to type the command: clear directly, which the box arbitrates with the handoff.
      if (pausedRef.current) {
        void clearSessionRef.current().catch((err: unknown) => setSendError(String((err as Error)?.message ?? err)));
        return;
      }
      setInput("/clear");
      setTimeout(() => {
        submitRef.current?.();
      }, 0);
    };
    window.addEventListener("manta-run-clear", onRunClear);
    return () => window.removeEventListener("manta-run-clear", onRunClear);
  }, [sessionId, setInput, setSendError]);

  // Review pane → composer bridge (BET-792). A draft note's "Send to agent"
  // appends the note text to the composer input WITHOUT sending — it fills the
  // input, it does not submit. The user's next Enter sends it through the
  // normal submit path.
  useEffect(() => {
    const onForgeComment = (e: Event) => {
      const detail = (e as CustomEvent).detail as
        | { sessionId?: string; text?: string }
        | undefined;
      if (detail?.sessionId !== sessionId || !detail?.text) return;
      setInput((prev) => (prev ? `${prev}\n${detail.text!}` : detail.text!));
      inputRef.current?.focus();
    };
    window.addEventListener("manta-forge-comment", onForgeComment);
    return () => window.removeEventListener("manta-forge-comment", onForgeComment);
  }, [sessionId, setInput]);

  // Sidebar → composer: ⌘T on a workspace that has one conversation opens it and asks for the cursor in its message box (live feedback, phase 3).
  // The activation focus below does not fire for a panel that is already the active one; this does.
  useEffect(() => {
    let raf = 0;
    const onFocusComposer = (e: Event) => {
      if ((e as CustomEvent<FocusComposerDetail>).detail?.sessionId !== sessionId) return;
      cancelAnimationFrame(raf);
      // after the active-panel flip has committed (focusing a hidden element is a no-op)
      raf = requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener(FOCUS_COMPOSER_EVENT, onFocusComposer);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener(FOCUS_COMPOSER_EVENT, onFocusComposer);
    };
  }, [sessionId]);

  // (manta-open-schedules / -secrets / -webhooks mobile bridges moved to
  // useSessionResources.)

  // Textarea auto-resize up to a 6-line cap. After resizing, if the transcript
  // is following the tail we re-scroll so the input growing pushes the chat
  // content up rather than sliding over it. Follows the panel's follow state
  // — the replacement for the deleted pin refs.
  const resizeInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const cap = 6 * 20;
    el.style.height = `${Math.min(el.scrollHeight, cap)}px`;
    if (followingRef.current) {
      scrollToTail();
    }
  }, [scrollToTail]);
  useEffect(() => {
    resizeInput();
  }, [input, resizeInput]);

  // Focus the chat input whenever this panel becomes the active one or its
  // owning session id changes. Covers two flows the user expects:
  //   1. Switching between sessions in the sidebar — focus follows the
  //      newly visible ChatPanel (the previous one had `isActive=false`).
  //   2. After `/clear` — the handler swaps in a new session id via
  //      `refresh()`, which mounts a NEW ChatPanel for the new session id
  //      (App.tsx keys panels by `chat:${sid}`). The new panel's first
  //      render returns "Loading session…" — the textarea is NOT in the
  //      DOM yet, so `inputRef.current` is null and `.focus()` no-ops.
  //      Depending on `messages` here re-fires the effect once the initial
  //      message fetch lands and the textarea actually exists.
  // Skip on the mobile shell — auto-focusing a textarea on touch devices
  // pops the soft keyboard before the user has decided to type, which is
  // disruptive on the drill-down session list flow.
  const messagesReady = !!messages || everLoadedRef.current;
  useEffect(() => {
    if (!isActive) return;
    if (!messagesReady) return;
    const el = inputRef.current;
    if (!el) return;
    if (el.closest(".mobile-body")) return;
    // RAF defers focus to after the active-panel `display:block` flip in
    // App.tsx has committed; focusing a hidden element is a no-op.
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [isActive, conversationId, messagesReady]);

  // Re-pin to bottom when this panel becomes active again.
  //
  // GOTCHA (inherited from the pin machinery): while App.tsx hides an inactive
  // panel with `display:none`, the scroller has no layout. New messages keep
  // accumulating while hidden, and on re-activation the user should be back at
  // the tail if they were there when the panel was deactivated. The panel's
  // follow state retains its last value across the hidden window (hidden
  // panels fire no scroll events), so gating on it reproduces the old "was at
  // bottom when deactivated" rule; a single tail scroll on reactivation is
  // all that's needed.
  useEffect(() => {
    if (!isActive) return;
    if (!followingRef.current) return;
    // Re-activation re-pin. The scroller was display:none while inactive, so at
    // this instant it has NOT re-measured: both a synchronous el.scrollTop =
    // el.scrollHeight and Virtuoso's scrollToIndex(LAST,end) land SHORT (the
    // real increaseViewportBy bottom crowds out the tail). Defer the true-bottom
    // write to after the browser has re-laid-out the now-visible scroller
    // (2x rAF — scrollHeight is then the real tail), and pin exactly to it. All
    // OTHER scrollToTail() callers run on a visible, measured scroller and stay
    // as they are. (BET-1003 — supersedes the BET-1001 scrollToIndex approach
    // which still landed ~216px above the tail under "content grew while
    // hidden".)
    setFollowing(true);
    const el = scrollerElRef.current;
    requestAnimationFrame(() => requestAnimationFrame(() => scrollElementToTail(el)));
  }, [isActive, setFollowing]);

  // Catch-up on reactivation. While inactive, scheduleRefetch and the delta
  // buffer are suppressed (see the gating refs near refetchTimer) so we don't
  // re-render a transcript the user can't see. On reactivation, pull the
  // canonical transcript NOW (if any refetch/delta was dropped while hidden)
  // through the catch-up path: the pill says so while it runs and a message the
  // user sends meanwhile is held until it lands (spec 2026-10-30-session-catch-up).
  // `catchUpSendRef` / `catchUpHasDraftRef` are filled below, once `submit` exists.
  const catchUpSendRef = useRef<
    ((textOverride?: string, attachmentsOverride?: Attachment[], delivery?: "steer" | "queue", keepDraft?: boolean) => void) | null
  >(null);
  const catchUpHasDraftRef = useRef(false);
  const catchUpCtl = useCatchUp({
    sessionId,
    isActive,
    status: catchUpStatus,
    catchUp,
    resetCatchUp,
    sendRef: catchUpSendRef,
    hasDraftRef: catchUpHasDraftRef,
    setInput,
    setSendError,
  });
  voiceSubmitRef.current = catchUpCtl.submit;
  voiceSendAloneRef.current = catchUpCtl.sendAlone;
  const runCatchUp = catchUpCtl.run;
  useEffect(() => {
    if (!isActive) return;
    if (refetchOwedWhileInactive.current) void runCatchUp();
  }, [isActive, sessionId, runCatchUp]);
  // The pending questions/permissions: their .asked events can be missed while
  // the panel is hidden and there is no delta/owed mechanism to replay them.
  useEffect(() => {
    if (!isActive) return;
    refreshQuestions();
    refreshPermissions();
  }, [isActive, refreshQuestions, refreshPermissions]);

  // ===== Busy send (cleanup spec §2) =====
  // A message sent while the agent is working is delivered INTO the running
  // turn by opencode (V2 steer) and listed in the pending card from the box's
  // inbox. It is its own path, not the idle submit(): it never touches
  // `running`, adds no optimistic transcript row, applies no model/agent
  // (those take effect from the next idle send), and clears the composer only
  // after the box accepted it. One in flight per panel.
  const busyInFlightRef = useRef(false);
  const [busySending, setBusySending] = useState(false);
  // Sends into a running turn run one after another (their order is the
  // order the user sent them), but none waits for the previous one's round
  // trip before showing: each appears in the pending card at once.
  const busyChainRef = useRef<Promise<void>>(Promise.resolve());
  // The box's agent packages, read at submit time (via the ref, so submit does not
  // re-rotate when the list refreshes), and one "@agent" dispatch in flight at a time.
  const { agents: packageAgents } = usePackageAgents();
  const packageAgentsRef = useRef(packageAgents);
  packageAgentsRef.current = packageAgents;
  // "@agent" requests sent from this panel whose job the store doesn't list yet (shown as "starting" cards).
  const [pendingAgentTasks, setPendingAgentTasks] = useState<PendingAgentTask[]>([]);
  const pendingAgentSeqRef = useRef(0);
  const sendWhileBusy = useCallback(async (args: {
    text: string;
    /** The composer text being submitted; null when the text came from an override (voice, /clear bridge), so there is no composer draft to clear. */
    draft: string | null;
    submitAttachments: Attachment[];
    /** "steer" = Now (Enter, the default); "queue" = After this turn (⌥Enter). */
    delivery?: "steer" | "queue";
    /** Not the composer's message: if it can't be sent, it goes under the composer's text. */
    keepDraft?: boolean;
  }) => {
    const { text, draft, submitAttachments, delivery = "steer", keepDraft } = args;
    const plan = planBusySend(text, MANTA_BUILTIN_NAMES, commandsRef.current);
    if (plan.kind === "refuse") {
      setSendError(plan.message);
      return;
    }
    // Only media chips become multimodal FileParts; path-ref chips were
    // already folded into `text`.
    const { sent: sentAttachments, media: readyAttachments } = splitSendableAttachments(submitAttachments);
    const resolvedMentions = plan.kind === "command" ? [] : resolveAgentMentions(text, agentMentions);
    const sentMentions = agentMentions;

    // Show it NOW: a "sending…" row in the pending card, and the composer
    // cleared (the submitted draft only — newer text the user typed stays).
    // A slash command's message id is minted by the box, so its row carries a
    // local id; a prompt carries the id it will have, so the box's own row
    // replaces it exactly.
    const rowId = plan.kind === "command" ? `local-${mintMessageId()}` : mintMessageId();
    setLocalPending((prev) => [
      ...prev,
      { id: rowId, text, delivery, createdAt: Date.now(), attachmentCount: readyAttachments.length, sending: true },
    ]);
    if (sentAttachments.length > 0) {
      const ids = new Set(sentAttachments.map((a) => a.id));
      setAttachments((prev) => prev.filter((a) => !ids.has(a.id)));
    }
    const clearedDraft = shouldClearDraft(draft, inputRef.current?.value ?? "");
    if (clearedDraft) {
      setInput("");
      setAgentMentions([]);
    }
    setSendError(null);
    appendPromptHistory(tmuxSession, windowIndex, text);
    setHistoryEpoch((e) => e + 1);

    const send = async () => {
      let posting = false;
      try {
        // A pending question blocks the turn: dismiss it first (awaited). On a
        // failure nothing is sent.
        const dismissed = await rejectPendingQuestions();
        if (!dismissed.ok) throw new Error(dismissed.error ?? "Couldn't dismiss the pending question");
        posting = true;
        if (plan.kind === "command") {
          await window.api.opencodeRunCommand({
            sessionId,
            command: plan.name,
            arguments: plan.args,
            attachments: readyAttachments,
            delivery,
          });
        } else {
          // Same `messageID` on every attempt: a retry after a request that did
          // reach the box never makes a second message (see sendRetry.ts).
          await sendWithRetry(() => window.api.opencodePrompt(
            sessionId,
            text,
            undefined,
            readyAttachments,
            resolvedMentions.length > 0 ? resolvedMentions : undefined,
            undefined,
            { delivery, messageID: rowId },
          ));
        }
        // Accepted. The row stays (now settled) until the box's list shows the
        // message, or briefly if it was delivered before ever being listed.
        setLocalPending((prev) => prev.map((l) => (l.id === rowId ? { ...l, settledAt: Date.now() } : l)));
        const lingerTimers = lingerTimersRef.current;
        const lingerId = setTimeout(() => {
          lingerTimers.delete(lingerId);
          setLocalPending((prev) => prev.filter((l) => l.id !== rowId));
        }, SENT_ROW_LINGER_MS);
        lingerTimers.add(lingerId);
        refreshInbox();
      } catch (e) {
        // Not sent: the row goes, and the message comes back into the composer
        // (if the user hasn't started a new one) with its attachments.
        setLocalPending((prev) => prev.filter((l) => l.id !== rowId));
        if (sentAttachments.length > 0) setAttachments((prev) => [...sentAttachments, ...prev]);
        const restored = clearedDraft && draft !== null && (inputRef.current?.value ?? "") === "";
        if (restored) {
          setInput(draft);
          setAgentMentions(sentMentions);
        }
        if (keepDraft) setInput((prev) => underDraft(prev, text));
        setSendError(
          (posting ? uncertainChatSendCopy(e) ?? transientSendFailureCopy(e, restored || !!keepDraft) : null) ?? `Couldn't send the message: ${String((e as Error)?.message ?? e)}`,
        );
      }
    };
    const run = busyChainRef.current.then(send);
    busyChainRef.current = run;
    await run;
  }, [sessionId, tmuxSession, windowIndex, agentMentions, rejectPendingQuestions, refreshInbox, setAttachments, setInput, setAgentMentions, setSendError, inputRef]);

  // A background run (v2-next B-behaviour 3). Its own path, like sendWhileBusy:
  // it never steers or touches the running turn (so NEVER a `delivery`), adds
  // no optimistic row (the card comes from the job store), and clears the
  // composer only after the box accepted the run. A refusal (cap, nesting,
  // not a command) shows its message and keeps the draft + attachments.
  const sendBackgroundCommand = useCallback(async (args: {
    text: string;
    draft: string | null;
    submitAttachments: Attachment[];
    agent?: string;
  }) => {
    if (busyInFlightRef.current) return; // a second Enter while one is in flight: no side effect
    const { text, draft, submitAttachments, agent } = args;
    const slashText = splitSlashText(text);
    if (!slashText) return;
    const { sent: sentAttachments, media: readyAttachments } = splitSendableAttachments(submitAttachments);
    busyInFlightRef.current = true;
    setBusySending(true);
    try {
      setSendError(null);
      appendPromptHistory(tmuxSession, windowIndex, text);
      setHistoryEpoch((e) => e + 1);
      const input: RunCommandInput = {
        sessionId,
        command: slashText.name,
        arguments: slashText.args,
        model: modelOverride ?? undefined,
        agent,
        attachments: readyAttachments,
        background: true,
      };
      await backgroundApi().opencodeRunCommand(input);
      if (sentAttachments.length > 0) {
        const ids = new Set(sentAttachments.map((a) => a.id));
        setAttachments((prev) => prev.filter((a) => !ids.has(a.id)));
      }
      if (shouldClearDraft(draft, inputRef.current?.value ?? "")) {
        setInput("");
        setAgentMentions([]);
      }
    } catch (e) {
      // Nothing cleared: the draft and its attachments stay for another try.
      setSendError(String((e as Error)?.message ?? e));
    } finally {
      busyInFlightRef.current = false;
      setBusySending(false);
    }
  }, [sessionId, tmuxSession, windowIndex, modelOverride, setAttachments, setInput, setAgentMentions, setSendError, inputRef]);

  const submit = useCallback(async (
    textOverride?: string,
    attachmentsOverride?: Attachment[],
    /** keepDraft: this message is not the composer's: leave its text, mentions and attachments alone. */
    opts?: { delivery?: "steer" | "queue"; keepDraft?: boolean },
  ) => {
    const submitAttachments = attachmentsOverride ?? attachments;
    // Block submit while any attachment is still uploading.
    if (submitAttachments.some((a) => a.status === "uploading")) {
      setSendError("Wait for attachments to finish uploading.");
      return;
    }
    // Files alone are a message too.
    const text = (textOverride ?? input).trim();
    if (!text && splitSendableAttachments(submitAttachments).sent.length === 0) return;
    // A handoff is running: nothing is sent. The composer's own text stays where it is; a message of its own goes under it.
    if (pausedRef.current) {
      if (opts?.keepDraft) setInput((prev) => underDraft(prev, text));
      return;
    }
    const appCommand = MANTA_BUILTIN_NAMES.has(/^\/(\S+)/.exec(text)?.[1] ?? "");
    // A compaction would throw away the handoff text being written.
    if (handingOffRef.current && /^\/compact(\s|$)/.test(text)) {
      setSendError(HANDING_OFF_NOW);
      return;
    }
    // "@agent …" (Agents Phase 1): the request becomes a task for that agent,
    // NOT a prompt to this chat's model. Decided before the busy branch and
    // before any optimistic row, so none of those paths ever sees it. Slash
    // commands keep their own paths.
    if (!splitSlashText(text)) {
      const pick = pickAgentDispatch(text, packageAgentsRef.current);
      if (pick) {
        handoffRef.current.messageSent();
        // Instant feedback: the card shows and the composer clears now; the box
        // takes a few seconds to set the task up. A refusal puts the text back.
        const agentName = packageAgentsRef.current?.find((a) => a.slug === pick.slug)?.name || pick.slug;
        const key = `pending-agent-${++pendingAgentSeqRef.current}`;
        const mentionsAtSend = agentMentions;
        const clearDraft = textOverride === undefined;
        const { sent: sentAttachments, media } = splitSendableAttachments(submitAttachments);
        const sentIds = new Set(sentAttachments.map((a) => a.id));
        setAttachments((prev) => prev.filter((a) => !sentIds.has(a.id)));
        setSendError(null);
        setPendingAgentTasks((list) => [...list, { key, agentName, request: text, createdAt: Date.now() }]);
        if (clearDraft) {
          setInput("");
          setAgentMentions([]);
        }
        appendPromptHistory(tmuxSession, windowIndex, text);
        setHistoryEpoch((e) => e + 1);
        try {
          const { jobId } = await window.api.agentsDispatch({ sessionId, directory: cwd ?? "", slug: pick.slug, ...agentTaskRequest(text, media) });
          setPendingAgentTasks((list) => list.map((p) => (p.key === key ? { ...p, jobId } : p)));
          // Backstop: never leave a "starting" card if the job never reaches the store.
          const lingerTimers = lingerTimersRef.current;
          const backstopId = setTimeout(() => {
            lingerTimers.delete(backstopId);
            setPendingAgentTasks((list) => list.filter((p) => p.key !== key));
          }, 15_000);
          lingerTimers.add(backstopId);
        } catch (e) {
          setPendingAgentTasks((list) => list.filter((p) => p.key !== key));
          // Not started: the files go back, the text too if the composer is still empty, and the reason is shown.
          setAttachments((prev) => [...sentAttachments, ...prev]);
          if (clearDraft) {
            setInput((cur) => (cur === "" ? text : cur));
            setAgentMentions((cur) => (cur.length === 0 ? mentionsAtSend : cur));
          }
          setSendError(`Couldn't start the task: ${String((e as Error)?.message ?? e)}`);
        }
        return;
      }
    }
    // Resolve the agent at SUBMIT time (not queue time) — a mode flipped
    // mid-turn must apply to the turn that actually runs (BET-949). Only send
    // it when plan is genuinely available AND on.
    const planAgent = plan.available && plan.on ? plan.agent : undefined;
    // The app's own commands are not messages.
    if (!appCommand) handoffRef.current.messageSent();
    // `/handoff` while the agent works: the box takes it now and hands off when the turn ends.
    const midTurnHandoff = running && runCapability === true && textOverride === undefined ? /^\/handoff(?:\s+([\s\S]*))?$/.exec(text) : null;
    if (midTurnHandoff) {
      setInput("");
      setSendError(null);
      appendPromptHistory(tmuxSession, windowIndex, text);
      setHistoryEpoch((e) => e + 1);
      await handoffRef.current.create("user", midTurnHandoff[1]);
      return;
    }
    // "Run in background" ticked (or the command always runs there): idle or
    // busy, the run goes to its own session and never steers this turn. Only
    // the composer's own text qualifies — a voice / bridge override has no box.
    if (textOverride === undefined && backgroundActiveRef.current && splitSlashText(text)) {
      await sendBackgroundCommand({ text, draft: input, submitAttachments, agent: planAgent });
      return;
    }
    // The AI is already working: deliver into the running turn (steer). Its own
    // path — see sendWhileBusy. The same during a handoff: the box keeps the message and lists it as waiting.
    if (running || (handingOffRef.current && !appCommand)) {
      await sendWhileBusy({
        text,
        draft: textOverride === undefined ? input : null,
        submitAttachments,
        delivery: opts?.delivery,
        keepDraft: opts?.keepDraft,
      });
      return;
    }
    // Record the prompt into the per-window localStorage list. epoch bump
    // drives useInputHistory to re-read storage on its next render.
    appendPromptHistory(tmuxSession, windowIndex, text);
    setHistoryEpoch((e) => e + 1);
    setSendError(null);
    setRunning(true); // optimistic — session.status will confirm
    if (!opts?.keepDraft) setInput("");
    // Snap the branch indicator to current truth on every submit.
    refreshBranch(cwd);
    // Forge state rides the same "ask the box" moment — a submit is the other
    // trigger (with the branch poll) for re-deriving the session's PR/checks.
    void refreshForge(cwd);
    // If the pinned todo list is fully terminal, hide the stale checklist.
    if (activeTodosRef.current && allTodosTerminal(activeTodosRef.current)) {
      setTodosDismissed(true);
    }

    // Optimistic transcript append — show the user's message NOW. The next
    // message-refetch (triggered by SSE) will overwrite `messages` entirely
    // with the canonical state.
    //
    // A prompt's row carries the id the message is sent with, so the box's
    // canonical message replaces it exactly and the card/transcript can tell
    // they are the same message. A slash command's id is minted by the box, so
    // its placeholder keeps the prefix id and goes with the first user message.
    // Only media chips become multimodal FileParts; path-ref chips were already
    // folded into `text` above.
    const { media: readyAttachments } = splitSendableAttachments(submitAttachments);
    const slashMatch = text.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
    const cmdName = slashMatch ? slashMatch[1] : null;
    const knownCommand =
      cmdName && commandsRef.current ? commandsRef.current.find((c) => c.name === cmdName) : null;
    const optimisticUserId =
      knownCommand && slashMatch ? `${OPTIMISTIC_COMMAND_PREFIX}${Date.now()}` : mintMessageId();
    const optimisticRow = buildOptimisticUserMessage({
      id: optimisticUserId,
      sessionId,
      text,
      attachments: readyAttachments,
      now: Date.now(),
    });
    setMessages((prev) => [...(prev ?? []), optimisticRow]);
    // Force-pin to the tail. The scroll is deferred to the force-tail effect
    // because the optimistic row above has not been committed yet — scrolling
    // here would land on the previous last message.
    forceTailRef.current = true;

    // Slash-command path: manta-local builtins → opencode commands → normal prompt.
    if (cmdName && MANTA_BUILTIN_NAMES.has(cmdName)) {
      setRunning(false);
      // manta builtins are renderer-only — no prompt actually sent, so strip
      // the optimistic transcript entry we just added.
      setMessages((prev) =>
        prev ? prev.filter((m) => m.info.id !== optimisticUserId) : prev,
      );
      try {
        if (cmdName === "clear") {
          await clearSessionRef.current();
        } else if (cmdName === "fork") {
          await forkSessionRef.current();
        } else if (cmdName === "compact") {
          await compactSessionRef.current();
        } else if (cmdName === "help") {
          setSystemNotice(buildHelpText(canStartNew));
        } else if (cmdName === "handoff") {
          // Whatever the mode (spec §4.1); the hook reports a failure through
          // the send-error card.
          await handoffRef.current.create("user", slashMatch?.[2]);
        }
      } catch (e) {
        setSendError(String((e as Error)?.message ?? e));
      }
      return;
    }

    // BET-1248: route the main conversation at boundaries ONLY — never on a
    // non-Auto session, never mid-exchange (this is submit(), the single send
    // path reachable from the composer and the queued drain, which goes through
    // submit too). All the judgement lives in routingBoundary.mjs; this
    // component supplies facts and applies the answer. A routing failure must
    // never fail a turn — it falls back to the previous routed model (or the
    // server default) and sends.
    let sendModel = modelOverride;
    if (autoActive && (text || readyAttachments.length > 0)) {
      const incumbent = routedModelRef.current;
      const incumbentModel = incumbent
        ? resolveActiveModel(models, incumbent, null)
        : null;
      const ctxTokens = latestTokensRef.current
        ? (latestTokensRef.current.input ?? 0) +
          (latestTokensRef.current.cache?.read ?? 0) +
          (latestTokensRef.current.cache?.write ?? 0)
        : undefined;
      // Only what can go inside the message matters to routing; the box names the rest to the agent.
      const requiredModes = readyAttachments.map((a) => mimeToInputMode(a.mime)).filter((m) => m === "image" || m === "pdf");
      const currentAgent = planAgent ?? "build";
      const { crossed, boundary, stillCapable } = crossesBoundary({
        hasRoutedModel: incumbent != null,
        agent: currentAgent,
        previousAgent: lastAgentRef.current,
        contextTokens: ctxTokens ?? undefined,
        incumbentContextLimit: incumbentModel?.limit?.context ?? undefined,
        requiredModalities: requiredModes,
        incumbentModel,
        incumbentHealthy: incumbentHealthRef.current,
        justCompacted: justCompactedRef.current,
        userRequested: pendingAutoUserRef.current,
      });
      justCompactedRef.current = false;
      pendingAutoUserRef.current = false;
      lastAgentRef.current = currentAgent;
      if (crossed) {
        try {
          const decision = await window.api.routingChoose({
            sessionId,
            directory: cwd ?? "",
            agent: currentAgent,
            surface: "main",
            contextTokens: ctxTokens,
            needs: {
              tools: true,
              image: readyAttachments.some((a) => mimeToInputMode(a.mime) === "image"),
              pdf: readyAttachments.some((a) => mimeToInputMode(a.mime) === "pdf"),
            },
            incumbent,
            // Optimizer P2.3 (BET-1345): the renderer reports the cached prefix
            // size it already has (latestTokensRef.cache.read) so the BOX can
            // price the rewarm cost — all pricing stays server-side.
            cachedPrefixTokens: latestTokensRef.current?.cache?.read ?? undefined,
          });
          // Remember the box's answer about the incumbent for the NEXT turn's
          // crossesBoundary (so an outage fires a CONSTRAINT boundary even before
          // this turn switches). Defaults healthy when the box didn't report.
          incumbentHealthRef.current = decision.incumbentHealthy !== false;
          // Optimizer P2.3: the decision's eco level feeds the Auto-row label
          // ("Eco" while the box moves the target tier under pressure).
          setRoutingEco(decision?.trace?.target?.eco ?? 0);
          // BET-1535 (S3, review Block 1): the typed health verdict — the router
          // knows every candidate is dead. The turn must NOT fall through to the
          // provider default (the very endpoint the verdict refused): refuse the
          // send with the typed reason. Mirrors the send-failure rollback below
          // (banner + optimistic row stripped + running cleared). This is the
          // ONE send-refusing branch, and it covers the queued-drain path too
          // (the drain re-enters submit()); the catch below — a routing
          // FAILURE — still never fails a turn.
          if (decision?.kind === "no-healthy-endpoint") {
            // BET-1537 (W9, review Block 2): the copy names WHAT was excluded
            // and WHY (the router's structured per-key states, worded by the
            // shared labels), and the banner carries the W8 reset affordance
            // inline — the providers behind the excluded keys.
            const copy = decision.copy ?? "Auto couldn't pick a healthy model. The turn was not sent; switch off Auto, reset health below, or pick a model to send.";
            setSendError(copy);
            setVerdictReset({ message: copy, providers: providersFromExcludedKeys(decision.excluded) });
            if (opts?.keepDraft) setInput((prev) => underDraft(prev, text));
            setRunning(false);
            setMessages((prev) =>
              prev ? prev.filter((m) => m.info.id !== optimisticUserId) : prev,
            );
            return;
          }
          const ranked = decision.model
            ? [decision.model, ...decision.alternatives]
            : decision.alternatives;
          // Hysteresis: only move off the incumbent when it genuinely fell out
          // (didn't survive the router's contention) OR it no longer fits the
          // turn (a CONSTRAINT boundary made it incapable/unhealthy — force the
          // switch away regardless of where it ranks). Otherwise keep it.
          if (
            decision.model &&
            shouldSwitch({
              incumbent,
              ranked,
              incumbentStillEligible: decision.incumbentStillEligible !== false,
              incumbentStillCapable: stillCapable,
              incumbentHealthy: decision.incumbentHealthy !== false,
              // Optimizer P2.3: the rewarm hysteresis — server-priced savings vs
              // the cost of re-warming the winner's cache prefix. Only prevents
              // a switch; never forces one. freeSwitch (post-compaction) is a
              // free moment with no prefix to re-warm.
              savingsPerTurn: decision.savingsPerTurn ?? undefined,
              rewarmCost: decision.rewarmCost ?? undefined,
              freeSwitch: boundary === BOUNDARY.COMPACTED,
            }).switch
          ) {
            const reason = decision.reason + (boundary ? ` · ${boundaryPhrase(boundary)}` : "");
            sendModel = applyRouted(decision.model, reason);
          }
        } catch {
          // Routing failure must never fail a turn — the turn still sends on the
          // previous routed model (or the server default). But it must not do so
          // silently: the chip would keep claiming Auto picked a model the router
          // never chose. Say so on the existing error banner.
          setSendError("Couldn't pick a model — sent on the default. Auto will try again next turn.");
        }
      }
    }

    // An idle send passes through the box's inbox for an instant before its
    // turn starts; it is shown as the optimistic row above, so keep its
    // transient inbox item out of the pending card (see cardItems).
    const idleWindow = { known: new Set(inboxItemsRef.current.map((i) => i.id)), until: Number.POSITIVE_INFINITY };
    idleSendWindowRef.current = idleWindow;
    try {
      if (knownCommand && slashMatch) {
        await window.api.opencodeRunCommand({
          sessionId,
          command: cmdName!,
          arguments: slashMatch[2] ?? "",
          model: sendModel ?? undefined,
          agent: planAgent,
          attachments: readyAttachments,
        });
      } else {
        // Resolve agent mentions to {value, start, end} offsets against the
        // text actually being submitted.
        const resolvedMentions = resolveAgentMentions(text, agentMentions);
        // Same `messageID` on every attempt: a retry after a request that did
        // reach the box never makes a second message (see sendRetry.ts).
        const reply = await sendWithRetry(() => window.api.opencodePrompt(
          sessionId,
          text,
          sendModel ?? undefined,
          readyAttachments,
          resolvedMentions.length > 0 ? resolvedMentions : undefined,
          planAgent,
          { messageID: optimisticUserId },
        ));
        // A handoff this panel didn't know of yet: the box keeps the message, so it is a waiting one, not a turn.
        if (reply?.held) {
          idleSendWindowRef.current = null;
          setIdleHiddenIds((prev) => new Set([...prev].filter((id) => id !== optimisticUserId)));
          setMessages((prev) => prev?.filter((m) => m.info.id !== optimisticUserId) ?? prev);
          setRunning(false);
          refreshInbox();
        }
      }
      if (!opts?.keepDraft) {
        setAttachments([]);
        setAgentMentions([]);
      }
    } catch (e) {
      // The composer was cleared above: put the message back unless the user has
      // already started a new one. Attachments were never cleared (only a
      // success clears them), so they are still on the composer.
      // (A fast failure can land before the clear has rendered, so the box still
      // showing the sent text counts as "nothing newer typed".)
      const sentText = textOverride ?? input;
      const shown = inputRef.current?.value ?? "";
      const restored = !opts?.keepDraft && (shown === "" || shown === sentText);
      if (restored) setInput(sentText);
      if (opts?.keepDraft) setInput((prev) => underDraft(prev, text));
      setSendError(uncertainChatSendCopy(e) ?? transientSendFailureCopy(e, restored || !!opts?.keepDraft) ?? String((e as Error)?.message ?? e));
      setRunning(false);
      // Strip the optimistic user entry so the transcript doesn't show a
      // message that never reached the server.
      setMessages((prev) =>
        prev ? prev.filter((m) => m.info.id !== optimisticUserId) : prev,
      );
    }
    idleWindow.until = Date.now() + IDLE_SEND_SETTLE_MS;
    // tmuxSession/windowIndex key the per-window prompt-history list (line
    // 720) — if they moved to a different owning window, submit must use the
    // NEW window's history, so they're deps. activeTodos + the session ops
    // (clear/fork/compact) are read via their ref mirror below (declared after
    // submit in this file — the established commandsRef pattern) so submit
    // always sees their current value without them re-rotating this callback.
  }, [input, running, sessionId, cwd, modelOverride, attachments, agentMentions, tmuxSession, windowIndex, plan, autoActive, models, applyRouted, sendWhileBusy, sendBackgroundCommand, canStartNew, runCapability, refreshInbox]);

  // Always-current ref to submit — lets the queued-message effect call the
  // latest version without adding submit to the effect's dependency array
  // (which would re-arm the effect on every keystroke).
  submitRef.current = submit;

  // The raw send behind the composer's hold-aware wrappers (useCatchUp), and the
  // draft check its release uses. ⌥Enter / Alt+Enter is "After this turn": while
  // the agent runs it is the same busy send with delivery:"queue"; idle it is an
  // ordinary send (submit ignores `delivery` outside the busy branch).
  catchUpSendRef.current = (textOverride, attachmentsOverride, delivery, keepDraft) => {
    void submit(textOverride, attachmentsOverride, { delivery, keepDraft });
  };
  catchUpHasDraftRef.current =
    !!input.trim() || splitSendableAttachments(attachments).sent.length > 0;

  // Post-commit half of submit()'s force-pin. Runs once per submit (the ref
  // gate), after React has committed the optimistic user row and after the
  // composer has resized, which is what makes `index: "LAST"` resolve to the
  // message the user just sent. Ordinary streaming stickiness is still
  // Virtuoso's followOutput — this effect does nothing when the ref is unset.
  useEffect(() => {
    if (!forceTailRef.current) return;
    forceTailRef.current = false;
    scrollToTail();
  }, [messages, scrollToTail]);

  // Optimistic "new session" auto-submit: seed the composer with the draft's
  // prompt and fire the panel's OWN submit once, on mount. Going through submit
  // (rather than calling opencodePrompt directly) gives the optimistic user
  // message + running indicator immediately, exactly like a normal send. The
  // defer is load-bearing: setInput runs synchronously, and submit is deferred
  // so the re-render reassigns submitRef.current to a closure holding the new
  // input (same rule as the queued-drain effect). A ref guard keeps it to one
  // submission even if the autoSubmit prop identity churns.
  const autoSubmitted = useRef(false);
  useEffect(() => {
    if (!autoSubmit || autoSubmitted.current) return;
    autoSubmitted.current = true;
    const { text, model, plan, attachments } = autoSubmit;
    setModelOverride(model ?? null);
    // The draft's plan mode rides the same one-shot channel as the model
    // (the new panel can mount before the draft finishes handing off, and its
    // plan state is seeded once from storage at mount — a side-channel write
    // could land after that read). syncPlan triggers a re-render that
    // reassigns submitRef.current to a closure holding the new plan, and the
    // actual submit stays deferred in the setTimeout below, so the first turn
    // runs as the chosen agent.
    syncPlan(plan ?? false);
    setInput(text);
    // (BET-1124) The draft staged files before the session existed — hand them
    // to the composer so submit()'s normal path sends them as files. Already
    // status:"ready"
    // with a remotePath, so no per-chip upload spinner/shake here.
    if (attachments?.length) setAttachments(attachments);
    // Clear the one-shot INSIDE the fired timeout, never in the effect body.
    // Clearing the store flips autoSubmit → undefined, which re-runs this
    // effect's cleanup (clearTimeout) and would cancel the deferred submit
    // before it fires — the exact "prompt never sent / blank session" bug.
    // The text is passed EXPLICITLY to submit (textOverride) so we don't depend
    // on the setInput re-render having committed before the timer fires.
    const t = setTimeout(() => {
      useStore.getState().setAutoSubmitPrompt(null);
      // Attachments ride the same explicit-override channel as the text: like
      // textOverride, this deferred first-turn submit must not depend on the
      // setAttachments re-render having committed a fresh closure before the
      // timer fires, or the staged draft file is silently dropped.
      submitRef.current?.(text, attachments);
    }, 0);
    return () => {
      clearTimeout(t);
      // Reset the guard in the cleanup so a React 18 StrictMode double-mount
      // (setup → cleanup → setup, both before any timeout fires) re-arms the
      // timer. Without this, the ref set in the first setup persists into the
      // second, which bails early on autoSubmitted — the composer is seeded
      // but the prompt is never sent: a blank new session with the text stuck
      // in the input. Each setup clears its predecessor's timer in its own
      // cleanup, so there is still exactly one submission per autoSubmit value.
      autoSubmitted.current = false;
    };
  }, [autoSubmit, setModelOverride, setInput, syncPlan, setAttachments]);

  // BET-795: inbox "Start a session" — seed the composer (setInput) but do NOT
  // submit. One-shot via the same ref guard idiom as autoSubmit. Clearing the
  // store flips seedPrompt → undefined; clearing inside the timeout (never the
  // effect body) keeps the effect's own cleanup from racing the clear.
  const seedApplied = useRef(false);
  useEffect(() => {
    if (!seedPrompt || seedApplied.current) return;
    seedApplied.current = true;
    const words = seedPrompt.text;
    setInput((draft) => withPrefill(draft, words)); // a draft already in the box is kept
    const t = setTimeout(() => {
      useStore.getState().setSeedPrompt(null);
    }, 0);
    return () => {
      clearTimeout(t);
      seedApplied.current = false;
    };
  }, [seedPrompt, setInput]);

  // The routines' status line opens this chat AT a message: once the transcript holds it, scroll there (one-shot, cleared either way).
  const jumpTarget = useStore((s) => (s.jumpTarget && conversationIds.split(",").includes(s.jumpTarget.sid) ? s.jumpTarget.messageId : null));
  useEffect(() => {
    if (!jumpTarget || !isActive || !joined) return;
    if (!joined.some((m) => m.info.id === jumpTarget)) {
      // In an earlier part that isn't loaded: read up to it (one in the live part is still on its way).
      if (useStore.getState().jumpTarget?.sid !== sessionId) {
        useStore.getState().setJumpTarget(null);
        jumpToLoaded.current(jumpTarget);
      }
      return;
    }
    const t = setTimeout(() => {
      scrollToMessage(jumpTarget, "auto");
      useStore.getState().setJumpTarget(null);
    }, 150);
    return () => clearTimeout(t);
  }, [jumpTarget, isActive, joined, sessionId, scrollToMessage]);

  const abort = useCallback(async () => {
    try {
      await window.api.opencodeAbort(sessionId);
    } catch (e) {
      setSendError(String((e as Error)?.message ?? e));
    }
    // Any question that was blocking this turn is dead now — reject it
    // server-side so it can't re-latch the sidebar's stale "?" glyph on a
    // later replay (BET-116). Cleanup, not the user's request: a card whose
    // rejection failed simply stays on screen (it is only removed on success).
    void rejectPendingQuestions().then((r) => {
      if (!r.ok) console.warn("[abort] pending question cleanup failed:", r.error);
    });
  }, [sessionId, rejectPendingQuestions]);

  // Permissions/questions replies — the ONE shared implementation
  // (makePermissionReplyHandler / makeQuestionReplyHandler in chatShared),
  // bound here to this surface's bus accessors. The factory is re-invoked per
  // render (cheap) and useCallback keeps the last identity until a dep moves.
  const replyPermission = useCallback(
    makePermissionReplyHandler({
      sessionId,
      dropPermission: setPermissions,
      setSendError,
      refreshPermissions,
      clearAttention: (sessionID) => useStore.getState().setChatAttention(sessionID, null),
    }),
    [sessionId, setPermissions, setSendError, refreshPermissions],
  );

  const replyQuestion = useCallback(
    makeQuestionReplyHandler({
      dropQuestion: setQuestions,
      setSendError,
      refreshQuestions,
      clearAttention: (sessionID) => useStore.getState().setChatAttention(sessionID, null),
    }),
    [setQuestions, setSendError, refreshQuestions],
  );

  const rejectQuestion = useCallback(
    async (q: QuestionRequest) => {
      const que = q.requestId;
      setQuestions((prev) => prev.filter((x) => x.id !== q.id));
      useStore.getState().setChatAttention(q.sessionID, null);
      if (!que) return; // nothing to tell the server; just clear the card
      try {
        await window.api.opencodeQuestionReject(que, q.sessionID);
      } catch (e) {
        setSendError(String((e as Error)?.message ?? e));
        refreshQuestions();
      }
    },
    [refreshQuestions],
  );

  // Questions from the agent tasks this chat started (agent screens spec §4.4). The task keeps working while one waits:
  // the card is the unchanged QuestionCard, merged with the session's own questions, and its buttons are routed by the
  // id prefix to the agents channels. Both calls are awaited; a refusal goes on the same send-error line as every other
  // chat failure. The card reads Sending… until the box confirms the answer, then it is gone (a delivery that later fails brings it back through the box's hint).
  const { questions: taskQuestions, refresh: refreshTaskQuestions, drop: dropTaskQuestion } = useTaskQuestions(sessionId);
  const taskQuestionRequests = useMemo(() => taskQuestions.map(taskQuestionRequest), [taskQuestions]);
  const openQuestionsByJob = useMemo(() => openQuestionCounts(taskQuestions), [taskQuestions]);

  // Bring a question card into view: asked by a notification or by the list's row, for the session's own questions and for stored
  // cards. The request waits until this panel is on screen and the card is loaded.
  const [soughtQuestion, setSoughtQuestion] = useState<{ id?: string } | null>(null);
  useEffect(() => {
    const w = window as QuestionScrollWin;
    const take = () => {
      if (!inConversation(w.__mantaScrollQuestionSession)) return;
      setSoughtQuestion({ id: w.__mantaScrollQuestionId ?? undefined });
      w.__mantaScrollQuestionSession = w.__mantaScrollQuestionId = null;
    };
    take();
    const onEvt = (e: Event) => {
      const detail = (e as CustomEvent).detail as { sessionId?: string; questionId?: string } | undefined;
      if (inConversation(detail?.sessionId)) {
        setSoughtQuestion({ id: detail?.questionId });
        w.__mantaScrollQuestionSession = w.__mantaScrollQuestionId = null;
      }
    };
    window.addEventListener("manta-scroll-to-question", onEvt);
    return () => window.removeEventListener("manta-scroll-to-question", onEvt);
  }, [sessionId, inConversation]);
  useEffect(() => {
    if (!soughtQuestion || !isActive || !messagesReady) return;
    const cards = [...questions, ...taskQuestionRequests];
    const { id } = soughtQuestion;
    if (id ? !cards.some((q) => q.id === id) : cards.length === 0) return;
    setSoughtQuestion(null);
    // The cards live in the transcript's footer: go to the tail, then, once that has been laid out, up to a card that sits above it.
    scrollToTail();
    const showWhole = () => {
      const el = scrollerElRef.current;
      const card = id && el ? [...el.querySelectorAll<HTMLElement>("[data-question-id]")].find((c) => c.dataset.questionId === id) : null;
      const above = el && card ? card.getBoundingClientRect().top - el.getBoundingClientRect().top : 0;
      if (above < 0) {
        setFollowing(false);
        el!.scrollTop += above;
      }
    };
    requestAnimationFrame(() => requestAnimationFrame(() => {
      scrollElementToTail(scrollerElRef.current);
      showWhole();
      // a transcript that has just been mounted is still measuring its rows, which moves the tail again
      setTimeout(showWhole, 400);
    }));
  }, [soughtQuestion, isActive, messagesReady, questions, taskQuestionRequests, scrollToTail, setFollowing]);

  const answerAnyQuestion = useCallback(
    async (q: QuestionRequest, answers: string[][]) => {
      if (!isTaskQuestionId(q.id)) return replyQuestion(q, answers);
      try {
        await window.api.agentsQuestionAnswer({ id: q.id, answers });
        // the box has the answer: the card is gone now, whether or not the refetch below succeeds (a failed one must not bring Submit back)
        dropTaskQuestion(q.id);
      } catch (e) {
        setSendError(String((e as Error)?.message ?? e));
      }
      // awaited: the list is re-read after either outcome (a confirmed answer's card is already off it)
      await refreshTaskQuestions();
    },
    [replyQuestion, setSendError, refreshTaskQuestions, dropTaskQuestion],
  );

  const dismissAnyQuestion = useCallback(
    async (q: QuestionRequest) => {
      if (!isTaskQuestionId(q.id)) return rejectQuestion(q);
      try {
        await window.api.agentsQuestionDismiss({ id: q.id });
      } catch (e) {
        setSendError(String((e as Error)?.message ?? e));
      }
      await refreshTaskQuestions();
    },
    [rejectQuestion, setSendError, refreshTaskQuestions],
  );

  // The active model, model-picker callbacks (selectModel / onSelectAuto /
  // onSelectEffort / undoRouted), the typeahead, the "model not in list" reset,
  // and ensureModels ALL live in useComposerController now — they are composer
  // state. `activeModel` is read from the controller
  // (destructured above) for ChatPanel's send-time capability + context checks.

  // App-control (BET-840/841): expose this panel's `selectModel` to App so the
  // box's `switch-model` app-control event drives the override through the same
  // path the picker uses (setModelOverride + setSessionChoice). Re-registers on
  // session change; unregisters on unmount so a closed panel can't be reached.
  useEffect(() => {
    registerModelControl?.(sessionId, selectModel);
    return () => unregisterModelControl?.(sessionId);
  }, [sessionId, selectModel, registerModelControl, unregisterModelControl]);


  // Session ops. All three depend on tmuxSession/windowIndex being non-null
  // (the panel hides the buttons otherwise). The store will pick up the new
  // project list automatically via the next refresh / sync delta call.
  const refresh = useStore((s) => s.refresh);

  const forkSession = useCallback(
    async (seedText?: string) => {
      if (!tmuxSession) return;
      if (agentChat) {
        setSendError(canStartNew ? `A conversation with ${agentChat.name} can't be forked. Use New conversation to start another.` : `A conversation with ${agentChat.name} can't be forked.`);
        return;
      }
      setSendError(null);
      try {
        const baseName = windowIndex != null ? `fork-${windowIndex}` : "fork";
        const windowName = `${baseName}-${Date.now().toString(36).slice(-4)}`;
        const { newSessionId, projects } = await window.api.opencodeForkSession({
          sessionId,
          sessionName: tmuxSession,
          windowName,
          // Empty string signals the main handler to resolve from the project's
          // stored defaultCwd (see resolveProjectCwd in src/main/index.ts).
          cwd: cwd ?? "",
        });
        await refresh();
        // BET-1351 "Quote in new session": seed the fork's composer with the
        // quote (a truncated pointer only resolvable in a session that carries
        // the transcript it points into) and land the user in the fork. Same
        // activate-then-seed pattern as InboxPalette's "Start a session".
        if (seedText) {
          useStore.getState().setSeedPrompt({ sid: newSessionId, text: seedText });
          const win = projects
            .flatMap((p) => p.windows)
            .find((w) => w.opencodeSessionId === newSessionId);
          if (win) await activateWindow(tmuxSession, win.index);
        }
      } catch (e) {
        setSendError(String((e as Error)?.message ?? e));
      }
    },
    [agentChat, canStartNew, sessionId, tmuxSession, windowIndex, cwd, refresh, activateWindow],
  );

  const compactSession = useCallback(async () => {
    setSendError(null);
    try {
      await window.api.opencodeCompactSession(sessionId);
      // session.compacted SSE will trigger a refetch; no manual reload needed.
    } catch (e) {
      setSendError(String((e as Error)?.message ?? e));
    }
  }, [sessionId]);

  // Clear session — extracted from the /clear slash-command path so the
  // SessionHeader menu (and the context popover's "Clear session" button)
  // can call it directly without routing through the composer. Same logic:
  // opencodeClearSession swaps in a new session id; the model override is
  // carried forward so the user doesn't re-pick after every clear.
  const clearSession = useCallback(async () => {
    // A clear can end a handoff under way: that row going is not "done".
    announcedHandoffRef.current = null;
    if (agentChat && !canStartNew) {
      // A specialist's conversation: nothing starts another (the box refuses it too). A typed /clear says so instead of doing nothing.
      setSendError(`${agentChat.name} has no new conversations: ask Manta in a project chat`);
      return;
    }
    if (agentChat) {
      // The lead's conversation: "New conversation" — a new session for the AGENT (its own key, its home) through its own channel; the
      // generic clear makes a session with no agent. This window carries the new one; the old stays listed and nothing is refused.
      // What the agent learned and each project's notes are untouched.
      setSendError(null);
      try {
        const cleared = await window.api.agentsClearChat({ slug: agentChat.slug, fromSessionId: sessionId });
        setSessionChoice(cleared.sessionId, sessionChoice);
        await refresh();
      } catch (e) {
        setSendError(String((e as Error)?.message ?? e));
      }
      return;
    }
    if (!tmuxSession || windowIndex == null) {
      setSendError("Can't clear — no owning tmux window.");
      return;
    }
    setSendError(null);
    try {
      const cleared = await window.api.opencodeClearSession({
        sessionName: tmuxSession,
        windowIndex,
        cwd: cwd ?? "",
        // Empty title so opencode auto-titles the fresh session from its next
        // user message; seeding "workspace / cleared" would be read back by the
        // auto-rename first-name path and stamp a workspace-prefixed name (BET-1100).
        title: "",
      });
      // /clear carries the session's model choice forward so the user doesn't
      // re-pick after every clear (including Auto); plan mode state on top.
      if (cleared?.newSessionId) {
        setSessionChoice(cleared.newSessionId, sessionChoice);
        if (planOn) {
          writePlanSaved(cleared.newSessionId, true);
        }
      }
      await refresh();
    } catch (e) {
      setSendError(String((e as Error)?.message ?? e));
    }
  }, [agentChat, canStartNew, sessionId, tmuxSession, windowIndex, cwd, planOn, refresh, sessionChoice]);

  // Current-value ref mirrors for `submit` — declared AFTER submit in this file
  // (the established commandsRef pattern), so submit reads these instead of
  // taking the callbacks as deps (which would hit the TDZ at submit's
  // declaration line). Kept current each render.
  const forkSessionRef = useRef(forkSession);
  forkSessionRef.current = forkSession;
  const compactSessionRef = useRef(compactSession);
  compactSessionRef.current = compactSession;
  const clearSessionRef = useRef(clearSession);
  clearSessionRef.current = clearSession;

  // Delete session — the SAME close flow as the sidebar (worktree clean-on-close, the dirty-tree question, the kill),
  // plus deleting this conversation. It runs on the box (`sessions:close`) bound to THIS window's identity.
  const closeCapability = useBoxCapability("sessions-close-1");
  const [deleteAsk, setDeleteAsk] = useState<{ title: string; body: string; removeLabel: string; keepLabel: string; path: string } | null>(null);
  const runDelete = useCallback(
    async (dirtyWorktree?: "remove" | "keep", shownPath?: string) => {
      if (!tmuxSession || windowIndex == null) return;
      if (closeCapability === false) {
        setSendError(UPDATE_BOX_NOTE_TEXT);
        return;
      }
      setSendError(null);
      setDeleteAsk(null);
      const w = useStore.getState().projects.find((p) => p.tmuxSession === tmuxSession)?.windows.find((x) => x.index === windowIndex);
      try {
        const res = await window.api.sessionsClose({
          project: tmuxSession,
          windowIndex,
          deleteConversation: true,
          ...(dirtyWorktree ? { dirtyWorktree } : {}),
          expect: { opencodeSessionId: sessionId, worktreePath: shownPath ?? w?.worktreePath ?? null },
        });
        if (res.ok === false && "needsConfirm" in res) {
          setDeleteAsk({ ...res.needsConfirm });
          return;
        }
        if (res.ok === false) {
          setSendError(res.error);
          return;
        }
        await refresh();
        if (res.notice) pushAppToast({ tone: "info", message: res.notice });
        for (const warning of res.warnings) pushAppToast({ tone: "error", message: warning });
      } catch (e) {
        const msg = String((e as Error)?.message ?? e);
        setSendError(isUnknownChannelError(msg) ? UPDATE_BOX_NOTE_TEXT : msg);
      }
    },
    [sessionId, tmuxSession, windowIndex, refresh, closeCapability, pushAppToast],
  );
  // An agent's conversation is deleted WHOLE: its live part and every earlier part of its handoff chain, through the agent's own
  // channel (their windows are closed, this one included). Ordinary sessions keep the flow above. What couldn't be deleted is said
  // in a toast (this panel's window may be gone) and stays listed.
  const agentConversations = useAgentConversations({ enabled: !!agentChat });
  // The number of earlier parts, or null while it isn't known (list not read yet, the read failed, or this conversation isn't in it):
  // the confirmation keeps Delete disabled until it is — it never assumes "none".
  const thisConversation = agentConversations.data?.find((c) => c.id === sessionId);
  const earlierParts: number | null = thisConversation ? thisConversation.earlierIds.length : null;
  const partsProblem = agentConversations.data
    ? thisConversation
      ? null
      : "this conversation isn't in the list yet"
    : agentConversations.unsupported
      ? "update the box"
      : agentConversations.error;
  const deleteAgentConversation = useCallback(async () => {
    if (!agentChat) return;
    if (earlierParts == null) {
      setSendError("Couldn't check this conversation's earlier parts, so nothing was deleted. Try again.");
      return;
    }
    setSendError(null);
    try {
      const res = await window.api.agentsDeleteConversation({ slug: agentChat.slug, sessionId, earlierParts });
      if (res.failed.length > 0) {
        const left = res.failed.map((f) => `${f.live ? "this conversation" : `an earlier part${f.title ? ` (“${f.title}”)` : ""}`}: ${f.error}`).join("; ");
        pushAppToast({ tone: "error", message: `Couldn't delete all of ${agentChat.name}'s conversation. Still there and listed — ${left}. Try again from its list.` });
      }
      await refresh();
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      setSendError(isUnknownChannelError(msg) ? UPDATE_BOX_NOTE_TEXT : msg);
    }
  }, [agentChat, sessionId, earlierParts, refresh, pushAppToast]);
  const deleteSession = useCallback(() => (agentChat ? deleteAgentConversation() : runDelete()), [agentChat, deleteAgentConversation, runDelete]);

  // Session deletion lives in the session header menu and the sidebar (both through `sessions:close`).

  // ===== Auto-rename =====
  // Derives a short tmux window name from the conversation every Nth completed
  // user turn. Title is generated by a throwaway opencode session via the
  // opencodeGenerateTitle IPC. Works on desktop and mobile because ChatPanel
  // is shared.
  const prevRunningForRenameRef = useRef(false);
  const lastAutoRenamedTurnRef = useRef(0);
  const autoRenameInFlightRef = useRef(false);
  const pendingRenameRef = useRef(false);

  useEffect(() => {
    // New conversation → reset the rename bookkeeping (a handoff keeps it: the turn count carries on).
    lastAutoRenamedTurnRef.current = 0;
    autoRenameInFlightRef.current = false;
    prevRunningForRenameRef.current = false;
    pendingRenameRef.current = false;
  }, [conversationId]);
  // Turns of the parts this panel saw handed off. The handoff message is the box's, not a turn of the user's.
  const liveTurnsRef = useRef({ sid: sessionId, turns: 0 });
  const carriedTurnsRef = useRef(0);
  if (liveTurnsRef.current.sid !== sessionId) {
    carriedTurnsRef.current += liveTurnsRef.current.turns;
    liveTurnsRef.current = { sid: sessionId, turns: 0 };
  }
  if (messages) liveTurnsRef.current.turns = countUserTurns(messages.filter((m) => !m.view?.handoff));

  // ARM on the running true→false edge. The transcript is STALE here
  // (300ms-debounced refetch), so we only flip the pending flag; evaluation
  // runs below once the settled transcript arrives.
  useEffect(() => {
    const wasRunning = prevRunningForRenameRef.current;
    prevRunningForRenameRef.current = running;
    if (wasRunning && !running) pendingRenameRef.current = true;
    else if (!wasRunning && running) pendingRenameRef.current = false;
  }, [running]);

  // EVALUATE when a rename is armed AND the transcript is settled. Runs on
  // every `messages` change while not running, so it catches the post-edge
  // refetch. The flag is cleared only when we actually fire a rename, or when
  // a new turn starts (the disarm above).
  useEffect(() => {
    if (running) return;
    if (!pendingRenameRef.current) return;
    if (!autoRenameSessions) return;
    if (!tmuxSession || windowIndex == null) return;
    if (autoRenameInFlightRef.current) return;

    const turns = carriedTurnsRef.current + liveTurnsRef.current.turns;
    if (turns <= lastAutoRenamedTurnRef.current) return; // already done this turn

    pendingRenameRef.current = false;

    // Shared rename tail: sanitize → rename the tmux window → refresh. Both
    // the first-name path and the every-Nth-turn path funnel through here so
    // there's exactly ONE rename code path.
    const renameWindow = async (raw: string) => {
      const name = sanitizeGeneratedTitle(raw);
      // Empty → generation failed/timed out; skip silently (never blank the
      // window name, and the rename IPC rejects empty names anyway) and report
      // failure so the first-name caller retries on the next turn.
      if (!name) return false;
      await window.api.tmuxRenameWindow({
        sessionName: tmuxSession,
        windowIndex,
        newName: name,
      });
      await refresh();
      return true;
    };

    // FIRST NAME — opencode's own session title is the preferred first name
    // (one cheap list call instead of a throwaway generation session). Only
    // runs before any auto-rename this session; once lastAutoRenamedTurnRef
    // is set, the every-Nth-turn path below takes over for drift tracking.
    // A continued conversation already has its name.
    if (lastAutoRenamedTurnRef.current === 0 && carriedTurnsRef.current === 0 && threadRef.current.ids.length === 0) {
      autoRenameInFlightRef.current = true;
      void (async () => {
        try {
          const sessions = await window.api.opencodeListSessions(cwd ?? "");
          const title = findSessionTitle(sessions, sessionId);
          if (title) {
            if (await renameWindow(title)) lastAutoRenamedTurnRef.current = turns;
            return;
          }
          // opencode does NOT auto-title a session created with an empty
          // title — verified live (1.18.10): the title stays "" even after
          // the first turn. BET-1100 assumed it did, so the first-name path
          // read back "" and silently skipped, leaving the creation-time
          // first-word placeholder ("im"). Fall through to the title agent
          // (opencodeGenerateTitle) so the first turn still yields exactly
          // ONE sensible rename. We advance lastAutoRenamedTurnRef ONLY on a
          // successful rename — a transient generation failure/timeout (raw
          // sanitizes to "") leaves the ref at 0 so the next turn retries,
          // matching the pre-BET-1100 first-name retry semantics instead of
          // costing the window its name for four extra turns.
          const raw = await window.api.opencodeGenerateTitle({
            directory: cwd ?? "",
            instruction: buildTitleInstruction(buildTitlePromptInput(messages)),
            sessionId,
          });
          if (await renameWindow(raw)) lastAutoRenamedTurnRef.current = turns;
        } catch {
          /* auto-rename is best-effort — never surface an error banner */
        } finally {
          autoRenameInFlightRef.current = false;
        }
      })();
      return;
    }

    if (!shouldAutoRename(turns)) return;

    const input = buildTitlePromptInput(messages);
    if (!input) return;

    autoRenameInFlightRef.current = true;
    lastAutoRenamedTurnRef.current = turns;
    void (async () => {
      try {
        const raw = await window.api.opencodeGenerateTitle({
          directory: cwd ?? "",
          instruction: buildTitleInstruction(input),
          sessionId,
        });
        await renameWindow(raw);
      } catch {
        /* auto-rename is best-effort — never surface an error banner */
      } finally {
        autoRenameInFlightRef.current = false;
      }
    })();
  }, [running, messages, autoRenameSessions, tmuxSession, windowIndex, cwd, refresh, sessionId]);

  // Voice, the attachment upload lifecycle (patchAttachment / addDroppedFiles /
  // onPaste / screenshots), and prompt-history navigation now live in
  // useComposerController (destructured above as `voice` / `addDroppedFiles` /
  // `navigateHistory` / `updateInputWithHistoryReset`). ChatPanel keeps only its
  // own panel-level drag overlay handlers (below).

  // removeAttachment, onPaste, and the pending-screenshot accept path are owned
  // by useComposerController now (they are the composer's own upload lifecycle).

  // Panel-level drag handlers. We listen on the chat container; the body of
  // the panel paints a dotted overlay while dragHover is true. App.tsx
  // already suppresses default drag/drop on the window so the renderer
  // doesn't navigate to file:// — we only handle the panel-local case.
  const onPanelDragEnter = useCallback((e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    // Paused: nothing can be attached, so no "Drop to attach".
    if (pausedRef.current) return;
    dragDepth.current++;
    setDragHover(true);
  }, []);
  const onPanelDragOver = useCallback((e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = pausedRef.current ? "none" : "copy";
  }, []);
  const onPanelDragLeave = useCallback((e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    // Nested-element crossing: only clear once the depth unwinds to zero
    // (leaving the panel, not crossing into a child).
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragHover(false);
  }, []);
  const onPanelDragEnd = useCallback(() => {
    // dragend fires when a drag operation ends even if dragleave never does
    // (e.g. the pointer leaves the window and the drop happens on the
    // desktop). Always unwind to zero so the overlay can't stay stuck.
    dragDepth.current = 0;
    setDragHover(false);
  }, []);
  const onPanelDrop = useCallback(
    (e: React.DragEvent) => {
      if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragHover(false);
      if (e.dataTransfer.files.length > 0) {
        void addDroppedFiles(e.dataTransfer.files);
      }
    },
    [addDroppedFiles],
  );

  // Prompt-history navigation (Up/Down) + the typing exit path are owned by
  // useComposerController now (`navigateHistory` / `updateInputWithHistoryReset`
  // destructured above).

  // BET-1351 — transcript quote bar. The hook is event-driven/one-shot: it
  // shows on pointerup / shift-arrow keyup, captures the selection position
  // once, and hides on the next scroll / pointerdown / Escape / action / session
  // change (see useTranscriptSelection). "Quote" prepends the blockquote line
  // to the composer; "Quote in new session" forks and seeds the fork's composer.
  const quoteToolbarRef = useRef<HTMLDivElement | null>(null);
  const { quote, quoteNow, quoteNewSessionNow } = useTranscriptSelection({
    scrollerRef: scrollerElRef,
    toolbarRef: quoteToolbarRef,
    sessionId,
    onQuote: useCallback(
      (block: string) => {
        updateInputWithHistoryReset(block + input);
        requestAnimationFrame(() => {
          const el = inputRef.current;
          if (!el) return;
          el.focus();
          const end = (block + input).length;
          el.setSelectionRange(end, end);
        });
      },
      [updateInputWithHistoryReset, input],
    ),
    onQuoteNewSession: useCallback(
      (block: string) => {
        void forkSession(block);
      },
      [forkSession],
    ),
  });

  // The composer's model-name pill (`modelLabel`, derived from the last
  // assistant message's modelID) is computed inside useComposerController now.

  // Latest assistant message's token usage — drives the running indicator's
  // `↑ N tokens · X% ctx` readout. Updates live as message parts stream in
  // (the refetch on message.part.updated reads fresh tokens from opencode).
  // session.next.step.ended (item 2) feeds stepTokens on every step boundary
  // and we prefer it here so the footer reflects the latest snapshot without
  // waiting for a re-fetch cycle.
  //
  // **GOTCHA — fall through "empty" tokens.** A freshly-streaming assistant
  // message has `tokens` either absent or all-zeros until the first step
  // boundary lands. The naive "first assistant from the tail" loop returned
  // that empty object, which made `ctxTokens === 0` and hid the context bar
  // for the entire streaming turn — the bar only re-appeared after the
  // step.ended event arrived (sometimes minutes later, after a long tool
  // call). Skip empty entries and keep walking back to the PRIOR turn's
  // tokens so the bar shows the last known good value during streaming.
  const latestTokens = useMemo<TokenUsage | null>(() => {
    if (stepTokens) {
      return {
        input: stepTokens.input,
        output: stepTokens.output,
        reasoning: stepTokens.reasoning,
        cache: stepTokens.cache,
      };
    }
    if (!messages) return null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const info = messages[i].info;
      if (info.role !== "assistant") continue;
      // `tokens` is declared on OpencodeMessageInfo (BET-733/L10) — shape
      // matches AssistantMessage.tokens from the OpenAPI doc.
      const t = info.tokens;
      if (!t) continue;
      const totalInput =
        (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0);
      if (totalInput <= 0) continue;
      return t;
    }
    return null;
  }, [messages, stepTokens]);

  // BET-1248: mirror latestTokens into a ref so submit's boundary routing reads
  // the CURRENT context size (it can't take latestTokens as a dep — it is
  // declared after submit — and a stale closure would miss context-outgrown).
  useEffect(() => {
    latestTokensRef.current = latestTokens;
  }, [latestTokens]);

  // ===== Stale prompt-cache + context window (WS11 D2) =====
  //
  // Both come from the box ready to render: the `cache` payload carries the
  // epoch-ms instant the prompt cache goes cold (`staleAt`); the `context` payload
  // is measured against the session's SELECTED model. The client only compares the
  // instant with its own clock — one timer at `staleAt`, no polling, no recompute.
  const staleAt = cachePayload?.staleAt ?? null;
  const [staleNow, setStaleNow] = useState(() => Date.now());
  useEffect(() => {
    if (staleAt == null) return;
    const wait = staleAt - Date.now();
    if (wait <= 0) {
      setStaleNow(Date.now());
      return;
    }
    // setTimeout caps at ~24.8 days; a TTL is minutes/hours.
    const id = setTimeout(() => setStaleNow(Date.now()), wait + 50);
    return () => clearTimeout(id);
  }, [staleAt]);
  const staleCache = useMemo<StaleCacheResult>(() => {
    const lastCompleted = cachePayload?.lastCompleted ?? null;
    return {
      isStale: staleAt != null && staleNow >= staleAt,
      idleMs: lastCompleted != null ? Math.max(0, staleNow - lastCompleted) : 0,
      staleTokens: cachePayload?.staleTokens ?? 0,
      ttlMs: cachePayload?.ttlMs ?? 0,
      lastCompleted,
      staleAt,
    };
  }, [cachePayload, staleAt, staleNow]);
  const ctxBreakdown: ContextBreakdown = contextPayload ?? EMPTY_CONTEXT_BREAKDOWN;
  const ctxLimit = contextPayload?.limit ?? null;

  // Most recent TodoWrite call from anywhere in the session — pinned under
  // either the running indicator (while a turn is live) or the final turn's
  // duration footer (when idle). Walks back through ALL messages, not just
  // the current turn, so the list persists across turns that don't update it.
  // Item 4: liveTodos (from todo.updated SSE) wins when set so the card
  // reflects in-flight ticks without waiting for the message re-fetch.
  // When todosDismissed is set (user submitted with all items terminal),
  // suppress the card until opencode writes a fresh list — see the send
  // handler and the `todos` frame branch in useSseBus.
  const activeTodos = useMemo<Array<Record<string, unknown>> | null>(() => {
    // Transcript fallback: most recent non-empty TodoWrite input. Only used
    // when no live todo.updated has been seen (liveTodos == null). The
    // live-vs-transcript-vs-dismissed precedence — including the critical
    // "empty live list = explicitly cleared, hide the card" rule — lives in
    // the pure, tested selectActiveTodos (chatUtils.ts).
    let transcriptTodos: Array<Record<string, unknown>> | null = null;
    if (messages) {
      outer: for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        for (let j = m.parts.length - 1; j >= 0; j--) {
          const p = m.parts[j];
          if (p.type === "tool" && (p as Record<string, unknown>).tool === "todowrite") {
            const state = (p as Record<string, unknown>).state as
              | { input?: { todos?: Array<Record<string, unknown>> } }
              | undefined;
            const todos = state?.input?.todos;
            if (Array.isArray(todos) && todos.length > 0) {
              transcriptTodos = todos;
              break outer;
            }
          }
        }
      }
    }
    return selectActiveTodos(
      liveTodos as Array<Record<string, unknown>> | null,
      transcriptTodos,
      todosDismissed,
    );
  }, [messages, liveTodos, todosDismissed]);
  // Current-value ref mirror for `submit` (declared after submit — commandsRef
  // pattern) so submit's todos auto-dismiss reads the latest activeTodos even
  // though activeTodos itself can't appear in submit's dep array.
  const activeTodosRef = useRef(activeTodos);
  activeTodosRef.current = activeTodos;

  // Turn boundary metadata: which assistant messages are the FINAL one of
  // their turn (i.e., immediately followed by a user message or end-of-list),
  // the cumulative duration of that turn (first assistant `created` →
  // last assistant `completed`), and the turn's total output tokens (read off
  // the last assistant message's `info.tokens.output` — the same persisted,
  // transcript-derived source the context bar uses, so it survives refresh).
  // Intermediate assistant messages within a multi-step turn get no footer —
  // only the final one does. While the turn is running, the footer is gated off
  // its still-streaming final assistant message (it would render behind the
  // working indicator); it appears once running flips false.
  const turnInfo = useMemo(() => turnInfoFromView(joined), [joined]);

  // Live metrics of the in-flight turn (startedAt, tokens, verb seed) for the
  // working row at the transcript tail. Recomputes on every messages change;
  // the row's per-second clock tick advances its elapsed label in place.
  const liveTurn = useMemo(() => computeLiveTurn(messages), [messages]);

  // ===== Session progress (BET-790/791) =====
  // Live "where is this turn right now" state served by `progress:get`,
  // refreshed on the `progress.updated` bus event (no poll). The server clamps
  // step monotonicity — the renderer only displays what it returns and never
  // re-derives a regressing step. Follows the established live-event-preferred
  // pattern (same as liveTodos): separate state from messages, reset on
  // session change, so a canonical transcript refetch cannot overwrite it.
  const [liveProgress, setLiveProgress] = useState<ProgressRecord | null>(null);
  const blockedRef = useRef(false);
  useEffect(() => {
    let active = true;
    setLiveProgress(null);
    blockedRef.current = false;
    const load = () => {
      window.api
        .progressGet(sessionId)
        .then((r) => {
          if (!active) return;
          setLiveProgress((r as ProgressRecord | null) || null);
        })
        .catch(() => { /* non-fatal — progress is ambient */ });
    };
    void load();
    const unsub = window.api.onProgressUpdated?.((p: { sessionID?: string }) => {
      if (p.sessionID && p.sessionID === sessionId) void load();
    });
    return () => {
      active = false;
      unsub?.();
    };
  }, [sessionId]);

  // `blocked` lights the same sidebar attention dot a pending question does,
  // reusing the existing setChatAttention latch (no parallel mechanism). It is
  // cleared only when we ourselves set it, so a concurrent question's latch is
  // never wiped — the model reports a different state (or the turn ends) and
  // the store's setActive clears the dot when the user focuses the window.
  useEffect(() => {
    const kind = progressAttentionKind(liveProgress?.state ?? null);
    // The rail-row tooltip label: only a WORKING turn's model-authored label
    // (blocked yields to its card, done/failed to the turn ending).
    const label =
      liveProgress?.state === "working" && liveProgress.label?.trim()
        ? liveProgress.label
        : null;
    useStore.getState().setChatProgressLabel(sessionId, label);
    if (kind) {
      blockedRef.current = true;
      useStore.getState().setChatAttention(sessionId, "blocked");
    } else if (blockedRef.current) {
      blockedRef.current = false;
      useStore.getState().setChatAttention(sessionId, null);
    }
  }, [liveProgress, sessionId]);

  // Slash-command provenance per USER message id. Two sources:
  //
  //   (1) The box's durable command-origin record, stamped onto the message as
  //       `info.command` (K6) — survives a reload and is what history shows.
  //   (2) The live `commandExecuted` frame (`commandByMessageId`), keyed by the
  //       USER message id the frame names — covers the moment between the frame
  //       and the next transcript refetch.
  //
  // V2 has no command templates and emits no command.executed of its own, so
  // there is no text-matching fallback: a command message the box could not
  // attribute simply shows its full text.
  //
  // This memo MUST live at panel scope (NOT inside messages.map), because the
  // map runs on every keystroke (the InputArea's `input` state lives in
  // ChatPanel and forces a re-render). The memo's key is the user-message id;
  // lookup inside the map is O(1) and the returned object is stable across
  // renders (a fresh `{name, arguments}` per render would defeat React.memo on
  // MessageRow).
  const userCommandInfo = useMemo<
    Map<string, { name: string; arguments: string; inline?: true }>
  >(() => {
    const out = new Map<string, { name: string; arguments: string; inline?: true }>();
    if (!joined) return out;
    for (const m of joined) {
      if (m.info.role !== "user") continue;
      const origin = m.info.command ?? commandByMessageId.get(m.info.id);
      if (origin) {
        out.set(m.info.id, origin);
        continue;
      }
      // A slash command sent as its own text (a skill, or a message typed as
      // `/name args`): the bubble keeps the composer's colour on `/name`.
      const token = parseSlashToken(concatUserMessageText(m), commands, MANTA_BUILTIN_NAMES);
      if (token) out.set(m.info.id, { name: token.name, arguments: "", inline: true });
    }
    return out;
  }, [joined, commandByMessageId, commands]);

  // BET-837: user-message-id → voice-note map. Passed to MessageRow exactly
  // like userCommandInfo — an O(1) Map lookup in messages.map, never an object
  // literal built inside the callback (that would defeat the row memo and
  // reintroduce documented keystroke lag).
  const voiceNoteByMessageId = useMemo(
    () => buildVoiceNoteMap(joined, voiceNotes),
    [joined, voiceNotes],
  );

  // BET-1148: inline media entries for THIS session (keyed by messageID), fed
  // by the App-level `media` bus listener. The object reference is stable
  // across unrelated sessions' updates, so this selector + the memo below only
  // re-render when this session's media actually changes (a begin/show/fail).
  const inlineMedia = useStore(useShallow((s) => partIds.split(",").map((id) => s.inlineMedia[id])));
  const mediaByMessageId = useMemo(
    () => new Map(inlineMedia.flatMap((m) => Object.entries(m ?? {}))),
    [inlineMedia],
  );

  // BET-1325: inline widget entries for THIS session (keyed by messageId),
  // fed by the App-level `widget` bus listener. Same stability shape as the
  // media map above — the map only re-renders when this session's widgets
  // change, so a keystroke in the composer re-renders the panel but not the
  // individual memoized WidgetBody leaves.
  const inlineWidgets = useStore(useShallow((s) => partIds.split(",").map((id) => s.inlineWidgets[id])));
  const widgetsByMessageId = useMemo(
    () => new Map(inlineWidgets.flatMap((w) => Object.entries(w ?? {}))),
    [inlineWidgets],
  );

  // The names of this chat's schedules and hooks, for the source rows of its background messages (a memo: the rows are memoised on it).
  const backgroundNames = useMemo(() => buildSourceNames(schedules, webhooks), [schedules, webhooks]);

  // Retry transcription for a note whose transcript came back empty (the 409
  // send path). On success append the (now-transcribed) record and clear the
  // pending row; the transcript flows through as a normal user message exactly
  // as a non-retry send would.
  const retryVoiceNote = useCallback(
    async (noteId: string) => {
      if (!pendingVoiceNote) return;
      const prev = pendingVoiceNote;
      setPendingVoiceNote({ ...prev, error: undefined });
      try {
        const res = await window.api.voiceRetryNote(noteId);
        if (res.ok && res.transcript) {
          const current = pendingVoiceNote;
          setVoiceNotes((existing) => {
            if (existing.some((n) => n.id === noteId)) return existing;
            return [
              ...existing,
              {
                id: noteId,
                sessionId,
                transcript: res.transcript,
                mime: "audio/webm",
                durationMs: current?.durationMs ?? 0,
                peaks: current?.peaks ?? new Uint8Array(0),
                createdAt: Date.now(),
                expiresAt: null,
                audioAvailable: true,
              },
            ];
          });
          setPendingVoiceNote(null);
          const text = res.transcript.trim();
          if (!text) return;
          // A retried take is its own message: the composer is not its business.
          voiceSendAloneRef.current(text);
          return;
        }
        setPendingVoiceNote({ ...prev, noteId, error: res.ok ? "Transcription failed" : res.error });
      } catch (e) {
        setPendingVoiceNote({ ...prev, noteId, error: e instanceof Error ? e.message : String(e) });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pendingVoiceNote, sessionId],
  );

  // What the transcript needs inside a line. Stable while the line doesn't change, so its rows aren't redrawn.
  const lineData = askLine?.line;
  const lineState = askLine?.state;
  const lineProject = askLine?.project;
  const showInMain = askLine?.show;
  const insideLine = useMemo(
    () =>
      lineData && lineState && lineProject != null && showInMain
        ? { line: { ...lineData, state: lineState }, show: (from: { sessionId: string; messageId: string }) => showInMain(lineProject, from) }
        : undefined,
    [lineData, lineState, lineProject, showInMain],
  );

  // Memoized TaskContext value. Identity-stable across keystroke renders
  // (input/typeahead state churn): only changes when one of the underlying
  // subagent maps or showThinking flips. Without the memo, the Provider
  // would re-render every TaskBody on every keystroke and the user would
  // see the expand state visually flash through React's reconciliation.
  const taskContextValue = useMemo<TaskContextValue>(
    () => ({
      expanded: expandedTasks,
      toggle: toggleTaskExpand,
      childMessages,
      childLoadedAllRef,
      loadEarlierChild: loadEarlierChildTranscript,
      loadingChildEarlier,
      showChild,
      failedChildren,
      liveStatus: liveChildStatus,
      showThinking,
    }),
    [
      expandedTasks,
      toggleTaskExpand,
      childMessages,
      loadEarlierChildTranscript,
      loadingChildEarlier,
      showChild,
      failedChildren,
      liveChildStatus,
      showThinking,
    ],
  );

  // ===== Pinned card stack (BET-783) =====
  // The cards that mount above the composer used to be ten hardcoded CardMount
  // blocks in JSX order, so the transcript was the only flexible child and a
  // permission request could land below three ambient cards. They are now DATA
  // — a list the pure `arrangeCards` arbiter (via <CardStack/>) sorts into a
  // blocking tier (always above ambient, at most one expanded) and an ambient
  // tier (fixed priority, at most two expanded, the rest rolled up).
  const AMBIENT_CARD: Record<string, { order: number; label: string }> = {
    retry: { order: 7, label: "↻ retry" },
    compaction: { order: 6, label: "↧ compaction" },
    "send-error": { order: 5, label: "⚠ error" },
    pending: { order: 4, label: "⏳ pending" },
    "compaction-notice": { order: 3, label: "⟳ compaction" },
    schedules: { order: 3, label: "⏰ schedule" },
    secrets: { order: 2, label: "🔑 secret" },
    webhooks: { order: 1, label: "🪝 webhook" },
  };
  // Monotonic first-seen arrival counter for blocking cards (BET-783 reviewer
  // Block). Records each blocking ask's true interleaved arrival across
  // permission requests AND delegate-approval, so "newest" is real arrival
  // order — NOT derived from the live array length. Deriving delegate's order
  // from `permissions.length` always out-ranks every newer permission, which
  // is exactly the "urgent thing demoted" failure this issue prevents. The
  // idempotent `map.size` assignment survives React StrictMode double-render
  // (second pass finds the id already present) and the per-session-instance
  // lifetime (ChatPanel is keyed by session id in App) makes it self-resetting.
  const blockingArrival = useRef<Map<string, number>>(new Map());

  // ===== Plan card (BET-951) =====
  // The plan_exit question is upgraded into a blocking plan card in the pinned
  // card stack. Detection is the BOX's and EXACT (`question.plan`: its `tool.callID` matched a `plan_exit` tool
  // part, never the question text); an older box sends none and the question stays an ordinary card. These are also EXCLUDED from the inline transcript question
  // rendering below so they never appear twice (once inline as a generic
  // QuestionCard, once in the stack).
  const [jobLimit, setJobLimit] = useState<number | null>(null);
  const planQuestions = useMemo(() => questions.filter((q) => q.plan != null), [questions]);
  // Read when a plan card shows: the box's limit can change while the app runs.
  const hasPlanCard = planQuestions.length > 0;
  useEffect(() => {
    if (!hasPlanCard) return;
    let live = true;
    window.api.configGet().then(
      (c) => live && setJobLimit(resolveMaxRunningJobs(c?.maxRunningJobs).limit),
      // (unknown: the button stays usable and the box's own refusal is shown)
      (e: unknown) => console.warn("couldn't read the box's job limit:", e),
    );
    return () => {
      live = false;
    };
  }, [hasPlanCard]);
  const planDataByQuestion = useMemo(
    () => new Map(planQuestions.map((q) => [q.id, q.plan as NonNullable<QuestionRequest["plan"]>])),
    [planQuestions],
  );

  // Delegate split control (BET-951).
  // Level 3 of the model precedence — "same as current" means the session's one
  // model (there is exactly one per session now).
  const sessionModel = useMemo<ModelSelection | null>(
    () =>
      modelOverride ??
      (defaultModel
        ? { providerID: defaultModel.providerID, modelID: defaultModel.modelID }
        : null),
    [modelOverride, defaultModel],
  );
  // The delegate picker's candidates are the box's (`models:picker.delegateGroups`).
  const delegateSelectable = useModelsPicker(models).delegateGroups;
  // Level 2 — the remembered delegation model for this project (written ONLY on
  // an explicit pick; an inherited default is never promoted into it).
  const delegateProjectKey = tmuxSession ?? sessionId;
  const rememberedDelegateModel = useMemo(
    () => readSavedDelegateModel(delegateProjectKey),
    [delegateProjectKey],
  );
  // The box runs a limited number of background jobs (its own setting). At the
  // limit the split control is disabled with a title saying so, rather than
  // accepting the click and failing after. Unknown until read: not disabled.
  const runningDelegates = useMemo(() => Object.values(jobs).filter(takesBoxSlot).length, [jobs]);
  const atDelegateCap = jobLimit !== null && runningDelegates >= jobLimit;

  const rememberDelegateModel = useCallback(
    (m: ModelSelection | null) => writeSavedDelegateModel(delegateProjectKey, m),
    [delegateProjectKey],
  );

  const buildPlanPrompt = useCallback(
    (q: QuestionRequest, feedback: string) => {
      const text = q.plan?.text ?? "";
      const trimmed = feedback.trim();
      return trimmed ? `${text}\n\n${trimmed}` : text;
    },
    [],
  );

  const buildHere = useCallback(
    async (q: QuestionRequest, feedback: string) => {
      // Answer "Yes" so opencode switches to the build agent...
      await replyQuestion(q, [["Yes"]]);
      // ...then re-send the plan text ourselves, with the user's feedback appended, as ONE message (a resubmit,
      // not a toggle, so the build turn runs with the session's one model and the feedback lands in it).
      // The text is mostly the plan the plan AGENT wrote, so it goes out `appGenerated`: the box never records
      // it as user-authored evidence (shared-knowledge §9.2) — the feedback riding in it doesn't count either.
      setPlanOn(false);
      writePlanSaved(sessionId, false);
      try {
        await window.api.opencodePrompt(sessionId, buildPlanPrompt(q, feedback), sessionModel ?? undefined, [], undefined, undefined, {
          appGenerated: true,
        });
      } catch (e) {
        setSendError(String((e as Error)?.message ?? e));
      }
    },
    [replyQuestion, sessionId, sessionModel, buildPlanPrompt, setPlanOn],
  );

  const keepPlanning = useCallback(
    async (q: QuestionRequest, feedback: string) => {
      // Answer "No" → RejectedError, plan mode STAYS ON.
      await replyQuestion(q, [["No"]]);
      // If the user asked for a change, hand that back to the plan agent so it
      // refines the plan (still in plan mode — no edits).
      const trimmed = feedback.trim();
      if (trimmed) {
        const planAgent = plan.available && plan.on ? plan.agent : undefined;
        try {
          await window.api.opencodePrompt(sessionId, trimmed, undefined, [], undefined, planAgent);
        } catch (e) {
          setSendError(String((e as Error)?.message ?? e));
        }
      }
    },
    [replyQuestion, sessionId, plan],
  );

  const startPlanDelegate = useCallback(
    (q: QuestionRequest, m: ModelSelection | null, feedback: string) => {
      return window.api
        .delegateStart({
          prompt: buildPlanPrompt(q, feedback),
          sessionID: sessionId,
          directory: cwd,
          model: m ? { providerID: m.providerID, modelID: m.modelID } : undefined,
        })
        .then((res) => {
          if (res?.ok === false) setSendError(res.error ?? "The background job couldn't be started");
        })
        .catch((e: unknown) => {
          setSendError(String((e as Error)?.message ?? e));
        });
    },
    [buildPlanPrompt, sessionId, cwd],
  );

  // The plan_exit card, built here and mounted in the transcript tail the SAME
  // way the questions are (it used to be pinned in the CardStack). Building the
  // element here keeps the closures over the plan data + the deterministic
  // URL; Transcript just mounts it. The stable `key={q.id}` preserves the
  // card's internal state (feedback / open model menu) across updates.
  //
  // ONE pending-action state drives the loading/disabled of all three actions
  // (Build here / Delegate / Send feedback) while their async call is in
  // flight — SQL no loading state existed before.
  const [pendingAction, setPendingAction] = useState<"build" | "delegate" | "feedback" | null>(null);
  // "Make it a routine" from the ⏰ card (routines spec §8.1): the follow-up being converted.
  const [convertJob, setConvertJob] = useState<ScheduledJob | null>(null);
  const convertWindowName = useStore(
    (s) => s.projects.find((p) => p.tmuxSession === tmuxSession)?.windows.find((w) => w.index === windowIndex)?.name ?? null,
  );
  // Routine run (spec §6.5): the context the transcript rows read. Its report is
  // always pinned as the transcript's tail card (see planCard below).
  const routineFirstUserId = useMemo(
    () => (routineRun ? messages?.find((m) => m.info.role === "user")?.info.id ?? null : null),
    [routineRun, messages],
  );
  const routineCtx = useMemo<RoutineRunContextValue | null>(
    () => (routineRun ? { ...routineRun, firstUserMessageId: routineFirstUserId } : null),
    [routineRun, routineFirstUserId],
  );
  const planCard = useMemo(() => {
    for (const q of planQuestions) {
      const data = planDataByQuestion.get(q.id);
      if (!data) continue;
      // The "Open page" link is the box's (`plan.pageUrl`, null when the box has no public base URL).
      const planCardUrl = data.pageUrl ?? "";
      return (
        <PlanCard
          key={q.id}
          data={data}
          models={delegateSelectable}
          remembered={rememberedDelegateModel}
          sessionModel={sessionModel}
          buildModelName={activeModel?.name ?? ""}
          atDelegateCap={atDelegateCap}
          busy={pendingAction}
          onBuildHere={(fb) => {
            setPendingAction("build");
            void buildHere(q, fb).finally(() => setPendingAction(null));
          }}
          onSendFeedback={(fb) => {
            setPendingAction("feedback");
            void keepPlanning(q, fb).finally(() => setPendingAction(null));
          }}
          onStartDelegate={(m, fb) => {
            setPendingAction("delegate");
            void startPlanDelegate(q, m, fb).finally(() => setPendingAction(null));
          }}
          onRememberDelegateModel={rememberDelegateModel}
          planUrl={planCardUrl}
          onOpenInBrowser={() => {
            if (planCardUrl) void window.api.openExternal(planCardUrl).catch(() => { /* best-effort */ });
          }}
        />
      );
    }
    return null;
  }, [planQuestions, planDataByQuestion, delegateSelectable, rememberedDelegateModel, sessionModel, activeModel, atDelegateCap, pendingAction, buildHere, keepPlanning, startPlanDelegate, rememberDelegateModel]);

  // A line's tail also holds the cards of its work items' questions.
  const lineNeeds = askLine?.needs;
  const lineHeld = lineData?.held;
  const tailCard = useMemo(
    () => lineNeeds ? (
      <>
        <LineNeeds data={lineNeeds.data} error={lineNeeds.error} reload={lineNeeds.reload} held={lineHeld} />
        {planCard}
      </>
    ) : planCard,
    [lineNeeds?.data, lineNeeds?.error, lineNeeds?.reload, lineHeld, planCard],
  );

  // Background-run cards in the transcript (v2-next N5), from the job store.
  // The transcript is only scanned for finished results when some job of this
  // session could still need a card, and the derived list keeps its identity
  // while it is unchanged, so streaming deltas never re-render the tail.
  const backgroundCardsRef = useRef<BackgroundCard[]>([]);
  const backgroundCards = useMemo<BackgroundCard[]>(() => {
    // A job reports to the session that started it, which after a handoff is an earlier part.
    const derived = (jobOwnership ? [] : partIds.split(",")).flatMap((sid) => {
      const mine = Object.values(jobs).filter((j) => isCardCandidate(j, sid));
      return mine.length === 0 ? [] : deriveBackgroundCards(mine, sid, collectFinishedKeys(joined));
    });
    const next = withPendingAgentCards(derived, pendingAgentTasks, new Set(Object.values(jobs).map((j) => j.id)));
    if (sameBackgroundCards(backgroundCardsRef.current, next)) return backgroundCardsRef.current;
    backgroundCardsRef.current = next;
    return next;
  }, [jobs, partIds, joined, jobOwnership, pendingAgentTasks]);

  // A press on the stopped card is an ordinary message from the user; the card says so when it can't be sent.
  const sendFromUser = useCallback(
    async (text: string) => {
      const messageID = mintMessageId();
      await sendWithRetry(() => window.api.opencodePrompt(sessionId, text, sessionModel ?? undefined, [], undefined, undefined, { messageID }));
    },
    [sessionId, sessionModel],
  );

  // The handoff row lives in the transcript tail (after the todos), not
  // the pinned stack; memoized on the row so streaming never re-renders it.
  const { startSuggested } = handoff;
  const handOffFromRow = useCallback(
    (id: string) => {
      // The button goes away with the row's next state: the cursor moves to the message box.
      inputRef.current?.focus();
      return startSuggested(id);
    },
    [startSuggested, inputRef],
  );
  const handoffRowNode = useMemo(
    () => (handoff.row ? <HandoffStateRow row={handoff.row} onHandOff={handOffFromRow} /> : undefined),
    [handoff.row, handOffFromRow],
  );

  const cards = useMemo<PinnedCardRender[]>(() => {
    const list: PinnedCardRender[] = [];
    const block = (id: string, order: number, render: React.ReactNode): PinnedCardRender =>
      ({ id, tier: "blocking", order, render });
    const amb = (id: string, render: React.ReactNode): PinnedCardRender => {
      const meta = AMBIENT_CARD[id];
      return { id, tier: "ambient", order: meta.order, label: meta.label, render };
    };
    const mng = (id: string, render: React.ReactNode): PinnedCardRender =>
      ({ id, tier: "management", order: AMBIENT_CARD[id].order, render });
    const blockOrder = (id: string): number => {
      const map = blockingArrival.current;
      let order = map.get(id);
      if (order === undefined) {
        order = map.size;
        map.set(id, order);
      }
      return order;
    };
    // Blocking tier — permission requests + delegate-approval, newest first.
    if (!viewOnly) {
      permissions.forEach((p) => list.push(block(
        `permission-${p.id}`, blockOrder(`permission-${p.id}`),
        <PermissionCard
          key={p.id}
          perm={p}
          onReply={(reply) => replyPermission(p.id, reply, p.sessionID)}
        />,
      )));
      if (pendingApproval) list.push(block(
        `delegate-${pendingApproval.id}`, blockOrder(`delegate-${pendingApproval.id}`),
        <DelegateApprovalCard
          approval={pendingApproval}
          error={approvalError}
          onApprove={(tools: DelegateApprovalTool[]) => decideApproval("approve", pendingApproval, tools)}
          onDecline={() => decideApproval("decline", pendingApproval, pendingApproval.tools)}
          />,
        ));
      // BET-791 [C9]: a model reporting it has STOPPED and needs a human
      // decision earns the one card `blocked` gets — a warn-toned ask in the
      // blocking tier, alongside permission and question, never below an
      // ambient card. It is not dismissible by ×; it clears when the model
      // reports a different state or the turn ends.
      if (liveProgress?.state === "blocked") {
        list.push(block(
          "progress-blocked", blockOrder("progress-blocked"),
          <BlockedProgressCard progress={liveProgress} />,
        ));
      }
      // NOTE: the plan_exit card (PlanCard) is intentionally NOT here any more
      // — it now renders in the transcript tail, mounted the same way as the
      // question cards (see `planCard`, passed to <Transcript>).
    }
    // Ambient tier — fixed priority, independent of arrival order.
    if (retryInfo) list.push(amb("retry",
      <div className="shrink-0 px-4 pt-2"><RetryCard info={retryInfo} /></div>));
    if (compactionState) list.push(amb("compaction",
      <div className="shrink-0 px-4 pt-2"><CompactionCard state={compactionState} /></div>));
    // BET-1347: the box compacted this conversation in the background — one
    // pass-by line, not a card. The box writes the whole line (wording, "while you
    // were away", the saving); an older box sends none, so nothing is shown.
    if (compactionNotice) {
      list.push(amb("compaction-notice",
        <div className="shrink-0 px-4 pt-2">
          <div className="opt-compact-line">{compactionNotice.text}</div>
        </div>));
    }
    if (sendError) list.push(amb("send-error",
      <div className="shrink-0 mx-4 mb-1 px-2 py-1 text-meta text-danger bg-danger-bg border border-danger/30 rounded-xs break-words flex items-start gap-2">
        <span className="flex-1">⚠ {sendError}</span>
        {/* BET-1537 (W9): the no-healthy-endpoint verdict's inline reset —
            the W8 manual reset per affected provider, result reported here. */}
        {verdictReset && sendError === verdictReset.message && verdictReset.providers.length > 0 && (
          <button
            onClick={() => void resetVerdictHealth()}
            disabled={verdictResetBusy}
            className="text-danger hover:text-danger underline leading-none px-1 whitespace-nowrap"
            title="Reset health and run one bounded probe per affected provider"
            data-testid="verdict-reset-health"
          >
            {verdictResetBusy ? "Resetting…" : "Reset health"}
          </button>
        )}
        {authReconnect && (
          <button onClick={openAuthReconnect} className="text-danger hover:text-danger underline leading-none px-1" title={`Open Accounts to reconnect ${authReconnect}`}>
            Reconnect
          </button>
        )}
        <button onClick={() => setSendError(null)} className="text-danger hover:text-danger leading-none px-1 inline-flex items-center" title="Dismiss" aria-label="Dismiss error">
          <X size={14} aria-hidden="true" />
        </button>
      </div>));
    if (cardItems.length > 0) list.push(amb("pending",
      <MeasureColumn>
        <div className="shrink-0 pb-2">
          <PendingMessagesCard
            items={cardItems}
            running={running}
            handingOff={handingOff}
            busyIds={inboxBusyIds}
            onSendNow={sendInboxNow}
            onWait={waitInboxItem}
            onCancel={cancelInboxRow}
            onEditLast={() => void editLastInboxItem()}
            actionsEnabled={inboxActionsEnabled}
            gateNote={inboxGateNote}
          />
        </div>
      </MeasureColumn>));
    if (!viewOnly) {
      if (openPanel === "schedules") list.push(mng("schedules",
        <div className="shrink-0 px-4 pt-2 pb-2">
          <ScheduledTasksCard
            jobs={schedules}
            error={scheduleError}
            onClose={closePanel}
            onConvert={setConvertJob}
            onDelete={(id) => {
              setSchedules((prev) => prev.filter((j) => j.id !== id));
              window.api.scheduleDelete(id).then(() => refreshSchedules()).catch((e: unknown) => {
                setScheduleError(e instanceof Error ? e.message : "delete failed");
                void refreshSchedules();
              });
            }}
          />
        </div>));
      if (openPanel === "secrets") list.push(mng("secrets",
        <div className="shrink-0 px-4 pt-2 pb-2">
          <SecretsCard
            secrets={secrets}
            error={secretError}
            sessionId={sessionId}
            onClose={closePanel}
            onSave={(input) => window.api.secretsSet(input).then((r) => {
              if (r && r.ok === false) { setSecretError(r.error || "save failed"); return false; }
              void refreshSecrets(); setSecretError(null); return true;
            }).catch((e: unknown) => {
              setSecretError(e instanceof Error ? e.message : "save failed"); return false;
            })}
            onUpdate={(id, patch) => window.api.secretsUpdate(id, patch).then((r) => {
              if (r && r.ok === false) return { ok: false, error: r.error || "save failed" };
              void refreshSecrets(); setSecretError(null); return { ok: true };
            }).catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : "save failed" }))}
            onDelete={(id) => {
              setSecrets((prev) => prev.filter((s) => s.id !== id));
              window.api.secretsDelete(id).then(() => refreshSecrets()).catch((e: unknown) => {
                const msg = e instanceof Error ? e.message : "delete failed";
                void refreshSecrets().then(() => setSecretError(msg));
              });
            }}
          />
        </div>));
      if (openPanel === "webhooks") list.push(mng("webhooks",
        <div className="shrink-0 px-4 pt-2 pb-2">
          <WebhooksCard
            hooks={webhooks}
            error={webhookError}
            onClose={closePanel}
            onDelete={(id) => {
              setWebhooks((prev) => prev.filter((h) => h.id !== id));
              window.api.webhookDelete(id).then(() => refreshWebhooks()).catch((e: unknown) => {
                setWebhookError(e instanceof Error ? e.message : "delete failed");
                void refreshWebhooks();
              });
            }}
          />
        </div>));
    }
    return list;
  }, [viewOnly, handingOff, permissions, pendingApproval, approvalError, decideApproval, retryInfo, compactionState, compactionNotice, sendError, authReconnect, verdictReset, verdictResetBusy, resetVerdictHealth, running, cardItems, inboxBusyIds, inboxActionsEnabled, inboxGateNote, sendInboxNow, waitInboxItem, cancelInboxRow, editLastInboxItem, openPanel, schedules, scheduleError, setConvertJob, secretError, secrets, webhooks, webhookError, closePanel, setSchedules, refreshSchedules, setScheduleError, setSendError, setPendingApproval, setSecrets, refreshSecrets, setSecretError, setWebhooks, refreshWebhooks, setWebhookError, sessionId, replyPermission, shipProposal, shipBusy, shipError, liveProgress]);


  // Previous sessions (spec §9): the chosen older session shown read-only in THIS
  // pane. A deleted one keeps its id in the links, so say it is gone instead of
  // failing to load. Everything below is the live session, left mounted.
  const pvShown = handoff.previousView;
  if (pvShown) {
    const pv = pvShown;
    const closePv = () => {
      handoff.closePrevious();
    };
    return (
      <div className="h-full w-full flex flex-col font-sans text-prose relative">
        {pv.deleted ? (
          <>
            <DeletedSessionNotice />
            <PreviousSessionBar label={pv.label} deleted onBack={closePv} />
          </>
        ) : (
          <ChatPanel
            key={pv.id}
            sessionId={pv.id}
            tmuxSession={null}
            windowIndex={null}
            cwd={cwd}
            isActive={isActive}
            projectName={projectName}
            winName={pv.label}
            readOnlyView={{ label: pv.label, onBack: closePv }}
          />
        )}
      </div>
    );
  }

  if (error || transcriptLoadError) {
    return (
      <div className="h-full w-full flex flex-col items-center justify-center gap-4 text-text-muted p-6 font-mono">
        <div className="max-w-md text-body text-center">
          <div className="font-semibold text-text mb-2">Couldn't load session</div>
          <pre className="whitespace-pre-wrap break-words text-meta text-text-faint">
            {transcriptLoadError ?? error}
          </pre>
          {transcriptLoadError && (
            <div className="mt-4 flex justify-center">
              <Button type="button" tone="default" onClick={retryTranscriptLoad}>
                Retry
              </Button>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (!messages && !everLoadedRef.current) {
    return (
      // The app's one waiting image, the same one iOS shows when a session
      // opens — replacing the generic grey ring that used to sit here.
      <div className="h-full w-full flex flex-col items-center justify-center gap-4 text-text-faint text-body">
        <MantaLoader size="screen" label="Connecting to session" />
        <span>Connecting to session…</span>
      </div>
    );
  }


  return (
    <RoutineRunContext.Provider value={routineCtx}>
    <div
      className="manta-chat-panel h-full w-full flex flex-col bg-bg font-sans text-prose relative"
      onDragEnter={onPanelDragEnter}
      onDragOver={onPanelDragOver}
      onDragLeave={onPanelDragLeave}
      onDragEnd={onPanelDragEnd}
      onDrop={onPanelDrop}
    >
      {/* Header dropped — manta's outer chrome already shows project/window. */}
      <div className="sr-only" role="status" data-testid="handoff-announcer">{handoffNews}</div>

      {/* Drop overlay: dotted border + tinted bg only while files are over */}
      {/* the panel. pointer-events-none so the inner DOM still receives the */}
      {/* drop event (overlay shouldn't intercept it). */}
      {dragHover && (
        <div
          className="absolute inset-2 z-30 pointer-events-none rounded-md border-2 border-dashed flex items-center justify-center"
          style={{
            borderColor: "var(--accent)",
            backgroundColor: "var(--accent-bg)",
          }}
        >
          <span className="text-body text-text" style={{ color: "var(--accent)" }}>
            Drop to attach
          </span>
        </div>
      )}

      {/* Session header (BET-415): owns SESSION STATE — git branch, context
          usage pill + popover, and the session menu (fork / compact / clear /
          delete). The composer below owns only composing. */}
      <Modal size="sm" open={deleteAsk != null} onDismiss={() => setDeleteAsk(null)} label="Uncommitted changes in this worktree">
        <div className="space-y-4">
          <h3 className="text-title font-semibold">{deleteAsk?.title}</h3>
          <div className="text-body text-text-faint break-all">{deleteAsk?.body}</div>
          <div className="flex justify-end gap-2">
            <Button tone="ghost" onClick={() => setDeleteAsk(null)}>
              Cancel
            </Button>
            <Button tone="default" onClick={() => void runDelete("keep", deleteAsk?.path)}>
              {deleteAsk?.keepLabel}
            </Button>
            <Button tone="danger" onClick={() => void runDelete("remove", deleteAsk?.path)}>
              {deleteAsk?.removeLabel}
            </Button>
          </div>
        </div>
      </Modal>
      {askLine ? (
        <LineHeader title={askLine.title} state={askLine.state} dropped={askLine.line.dropped} active={isActive} onBack={askLine.onBack} />
      ) : (
      <SessionHeader
        sessionId={sessionId}
        branch={branch}
        ctxBreakdown={ctxBreakdown}
        ctxLimit={ctxLimit}
        staleCache={staleCache}
        modelName={contextModelLabel(models ?? [], contextPayload?.model, contextPayload?.basis, activeModel ? activeModel.name : null)}
        hasSession={!!tmuxSession && windowIndex != null}
        readOnly={viewOnly || !!routineRun}
        routineChrome={routineRun ? routineHeaderChrome(routineRun) : undefined}
        handoff={{
          previous: handoff.previous,
          onOpenPrevious: handoff.openPrevious,
          onHandOff: () => handoff.create("button"),
        }}
        onFork={() => void forkSession()}
        onCompact={() => void compactSession()}
        compactBlocked={paused ? PAUSED_WHY : handingOff ? HANDING_OFF_NOW : undefined}
        onClear={() => void clearSession()}
        onDelete={() => void deleteSession()}
        breadcrumb={projectName ? { project: projectName, window: winName } : null}
        leadWindow={isLeadConversationWindow(tmuxSession, cwd)}
        agentConversation={
          agentChat
            ? { name: agentChat.name, onOpenProfile: () => window.dispatchEvent(new CustomEvent("manta-open-agent-profile", { detail: { slug: agentChat.slug } })), ...(canStartNew ? { onNew: () => void clearSession() } : {}), earlierParts, partsProblem, onRetryParts: () => void agentConversations.reload() }
            : undefined
        }
        hiddenStatusItems={hiddenStatusItems}
        pr={forge.pr}
        checks={forge.checks}
        view={forge.view}
        forgeViewOutdated={forge.viewMissing || prViewCapability === false}
        forgeConnected={forge.connected}
        forgeKind={forge.kind}
        forgeConnectOfferDismissed={forgeConnectOfferDismissed}
        onOpenExternal={(url) => void window.api.openExternal(url)}
        onFillComposer={updateInputWithHistoryReset}
        onDismissForgeConnect={dismissForgeConnect}
        onConnectForge={openConnectGithub}
        onMerge={() => void doMerge()}
        mergeBusy={mergeBusy}
        mergeError={mergeError}
        shipBusy={shipBusy}
        shipError={shipError}
        shipWarning={shipWarning}
        onShipWarningResult={(pushAnyway) => {
          setShipWarning(null);
          if (pushAnyway && shipWarning) void confirmShip(shipWarning.sha);
        }}
        shipBase={shipProposal?.base ?? null}
        shipFileCount={shipProposal?.fileCount ?? null}
        shipTitle={shipProposal ? shipProposal.title : null}
        justShipped={shipJustCreated}
        base={forge.base}
        aheadCount={forge.aheadCount}
        onCreatePr={() => void confirmShip()}
        onEnsureShipPreview={() => void ensureShipPreview()}
      />
      )}
      {routineRun && <RoutineRunBar binding={routineRun} />}

      {/* The transcript region owns its own positioning context so the
          jump-to-latest button floats at the BOTTOM OF THE TRANSCRIPT — above
          the card stack and the composer, both of which change height. */}
      <div className="manta-transcript-region relative flex-1 min-h-0 flex flex-col">
        <QuoteToolbar
          quote={quote}
          toolbarRef={quoteToolbarRef}
          onQuote={quoteNow}
          onQuoteNewSession={quoteNewSessionNow}
        />
        <VoicePlaybackProvider active={isActive}>
          <ExplorerOwnerProvider owner={explorerOwner}>
          <OpenQuestionsByJobContext.Provider value={openQuestionsByJob}>
          <Transcript
            messages={shownMessages ?? messages ?? NO_MESSAGES}
            asks={mainAsks}
            virtuosoRef={virtuosoRef}
            sessionId={sessionId}
            setMessages={setMessages}
            loadedAllRef={loadedAllRef}
            taskContextValue={taskContextValue}
            showThinking={showThinking}
            running={running}
            liveTurn={liveTurn}
            isActive={isActive}
            activeTodos={activeTodos}
            onDismissTodos={dismissTodos}
            // BET-418 §D: a job session is read-only — never show its (anyway
            // impossible) question cards. Defensive: a job's pre-flight ruleset
            // means it never generates asks.
            questions={viewOnly ? [] : [...questions.filter((q) => q.plan == null), ...taskQuestionRequests]}
            turnInfo={turnInfo}
            finishByMessageId={finishByMessageId}
            userCommandInfo={userCommandInfo}
            voiceNoteByMessageId={voiceNoteByMessageId}
            mediaByMessageId={mediaByMessageId}
            widgetsByMessageId={widgetsByMessageId}
            backgroundNames={backgroundNames}
            pendingVoiceNote={pendingVoiceNote}
            onRetryVoiceNote={retryVoiceNote}
            onReplyQuestion={answerAnyQuestion}
            onRejectQuestion={dismissAnyQuestion}
            planCard={
              routineRun && hasReportView(routineRun.run) ? <RoutineReportCard /> : askLine?.state === "stopped" && !running ? (
                <>
                  {tailCard}
                  <StoppedCard send={sendFromUser} disabled={paused} />
                </>
              ) : tailCard
            }
            backgroundCards={backgroundCards}
            insideLine={insideLine}
            handoffRow={handoffRowNode}
            earlierPart={agentChat && handoff.earlier ? <EarlierPartFold earlier={handoff.earlier} onOpen={handoff.openPrevious} /> : undefined}
            history={readOnlyView || routineRun ? undefined : thread}
            scrollerElRef={scrollerElRef}
            followingRef={followingRef}
            onFollowingChange={setFollowing}
            motionStateRef={motionStateRef}
            rowLocatorRef={rowLocatorRef}
          />
          </OpenQuestionsByJobContext.Provider>
          </ExplorerOwnerProvider>
        </VoicePlaybackProvider>
        {/* The catch-up pill takes the jump button's place while it is shown. */}
        {catchUpCtl.pill && <CatchUpPill {...catchUpCtl.pill} />}
        <button
          type="button"
          className="manta-jump-latest"
          data-shown={!following && !catchUpCtl.pill}
          aria-hidden={following || !!catchUpCtl.pill}
          tabIndex={following || catchUpCtl.pill ? -1 : 0}
          aria-label="Jump to latest"
          title="Jump to latest"
          onClick={scrollToTail}
        >
          <ArrowDown size={16} aria-hidden />
        </button>
      </div>

      {/* Pinned card stack above the composer (BET-783): blocking always
          above ambient, at most one blocking expanded, at most two ambient
          expanded (rest rolled up); the whole stack is capped at 30vh with
          internal scroll so the transcript stays the flexible child of the
          panel. Read-only job sessions (jobOwnership) never mount these — the
          ReadOnlyJobBar below replaces the composer instead. */}
      <CardStack cards={cards} sessionId={sessionId} />

      {readOnlyView ? (
        <PreviousSessionBar label={readOnlyView.label} deleted={false} onBack={readOnlyView.onBack} />
      ) : routineRun ? (
        // A routine's run: its composer sends the report to the project chat, not to this session (which a task of that chat owns).
        // Only a run with a report has anything to send.
        routineRun.run.report ? <RoutineComposer run={routineRun.run} routine={routineRun.routine} /> : null
      ) : jobOwnership ? (
        <ReadOnlyJobBar
          view={jobOwnership}
          error={jobBarError}
          onGoToParent={() => {
            const parent = jobOwnership.parent;
            if (parent) setActive(parent.project, parent.windowIndex);
          }}
          onStop={() => {
            if (!jobOwnership.stoppable) return;
            setJobBarError(null);
            window.api
              .delegateStop(jobOwnership.id)
              .then((r) => {
                if (r && r.ok === false) {
                  setJobBarError(r.error ?? r.reason ?? "The job could not be stopped");
                  return;
                }
                void refreshJobView();
              })
              .catch((e: unknown) => setJobBarError(`Couldn't stop the job: ${e instanceof Error ? e.message : String(e)}`));
          }}
        />
      ) : (
      <>
      <Composer
        {...composer.composerProps}
        showHandoffMode={!agentChat}
        agentChat={!!agentChat}
        webhookCount={webhooks.length}
        // The send transport is ChatPanel's own — its `submit` is entangled with
        // routing / optimistic transcript / compaction and is NOT composer state,
        // so it is spread on top of the controller's ready-to-render bundle. The
        // pop-last gesture (onQueuePop) is already wired in the controller
        // config to ChatPanel's pending-message inbox via queuePopRef.
        submit={catchUpCtl.submit}
        onSubmitAfterTurn={catchUpCtl.submitAfterTurn}
        sendHeld={catchUpCtl.sendHeld}
        onCancelHeldSend={catchUpCtl.cancelHold}
        sendBusy={busySending}
        slash={{ token: slashToken, background: runInBackground, onBackgroundChange: setRunInBackground }}
        abort={abort}
        running={running}
        {...(askLine ? { to: askLine.title, placeholder: askLine.placeholder, escapeAborts: false } : {})}
      />
      </>
      )}

      {/* BET-943: "Connect GitHub" device-code modal, opened from the session
          header's connect offer. Kept MOUNTED + gated by `open` (how `Modal`
          plays its exit animation). onConnected closes it and re-reads
          forgeStatus so the offer disappears and the checks/PR chips appear. */}
      <Modal
        open={connectGithubOpen}
        onDismiss={() => setConnectGithubOpen(false)}
        size="sm"
        padded={false}
        label="Connect GitHub"
      >
        <ConnectGithubPanel
          onConnected={() => {
            setConnectGithubOpen(false);
            if (cwd) void refreshForge(cwd);
          }}
          onCancel={() => setConnectGithubOpen(false)}
        />
      </Modal>
      <ConvertToRoutineModal
        // The job may be stored under a session this chat replaced (auto-handoff), so the folder
        // and the "runs inside" name come from THIS chat.
        followup={convertJob && sessionId ? { ...followupFromJob(convertJob), sessionID: sessionId, sessionName: convertWindowName } : null}
        onClose={() => setConvertJob(null)}
        onConverted={(r) => {
          setConvertJob(null);
          void refreshSchedules();
          window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { id: r.id } }));
        }}
        onTestRun={(_r, runId) => {
          setConvertJob(null);
          void refreshSchedules();
          window.dispatchEvent(new CustomEvent("manta-open-routine", { detail: { runId } }));
        }}
      />
    </div>
    </RoutineRunContext.Provider>
  );
}
