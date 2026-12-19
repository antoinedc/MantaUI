// ===== Transcript =====
//
// Extracted from ChatPanel.tsx (BET-63). The scrolling message list: the
// virtualized scroll container, the per-message `MessageRow`, the tail-of-
// transcript live-todos card, the working indicator, and the pending-question
// cards. Purely presentational — every piece of state (messages, the derived
// per-message maps, running, activeTodos, questions) and every callback
// (replyQuestion / rejectQuestion) is passed in by ChatPanel.
//
// BET-679 replaces the hand-rolled v4 scroll/pin machinery (four generations
// of pin-to-bottom bugs, see AGENTS.md "Chat transcript pin-to-bottom") with
// react-virtuoso (MIT). Virtuoso owns scrolling, pinning (followOutput),
// prepending (firstItemIndex) and follow-output. The transcript-state hook no
// longer carries any scroll refs or scroll math.
//
// The `TaskContext.Provider` also lives here (wrapping the Virtuoso) so
// TaskBody descendants can read subagent state without prop-drilling; the
// provider VALUE is memoized by ChatPanel (`taskContextValue`) for keystroke
// stability, so passing it through as a prop keeps that identity intact.

import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, MotionConfig, motion } from "framer-motion";
import { Virtuoso, type ListProps, type VirtuosoHandle } from "react-virtuoso";
import { TaskContext, type TaskContextValue, presentVerbFor } from "./chatShared";
import { ActiveTodos, MessageRow } from "./MessageRow";
import { MantaLoader } from "./MantaLoader";
import { useStore } from "./store";
import { StatusLogo } from "./work/StatusLogo";
import { WorkChatProvider, useProjectArtifacts } from "./work/WorkChatProvider";
import { ChatArtifactCards } from "./work/ChatArtifactCard";
import { NO_ARTIFACTS, conversationJobIds, matchArtifacts, stabilizeArtifacts, type ArtifactsByMessage } from "./work/artifactMatch";
import { RunStatusLines } from "./work/TaskStatusLine";
import { useWorkModes } from "./work/workModes";
import { NO_STEPS, computeSteps, stabilizeSteps, withoutToolBlocks, type StepsByMessage } from "./work/stepSummary";
import { MOTION_FAST } from "./chatMotion";
import { CardMount } from "./components/CardMount";
import { DisclosureChevron, ToolActivityList } from "./ToolGroup";
import { setGroupExpanded, useGroupExpanded } from "./toolGroupExpansion";
import { getRunMap, opencodeMessagesTracked, useRunMap } from "./runEpoch";
import { useBoxCapability } from "./hooks/useBoxCapabilities";
import {
  isRenderableRow,
  layoutTranscript,
  locateVisibleRow,
  stabilizeLayout,
  type Block,
  type RowLocation,
  type ToolGroup,
  type TranscriptLayout,
} from "./toolActivity";
import { WORKING_TICK_MS, nowMs, useClockTick } from "./clock";
import { QuestionCard } from "./Cards";
import { Button } from "./Button";
import { ErrorBoundary } from "./ErrorBoundary";
import { PendingVoiceRow, type PendingVoiceNote } from "./VoiceNote";
import { BackgroundRunCards } from "./BackgroundCards";
import { MoveMenu } from "./topics/MoveMenu";
import { FirstUse } from "./topics/FirstUse";
import { SinceDivider } from "./topics/SinceDivider";
import { scrollSettled } from "./topics/scrollSettled";
import { TopicRowExtras } from "./topics/TopicRowExtras";
import type { TopicsTranscript } from "./topics/types";
import type { TopicExtra } from "./topics/focus";
import { applyTopicFilter } from "./topics/focus";
import { anchorBackgroundCards, type BackgroundCard } from "./backgroundRun";
import { BackgroundBlockRow, type ReplyDrawing } from "./BackgroundMessages";
import { planBackground, revealFor, stabilizePlan, type BackgroundPlan, type SourceNames } from "./backgroundMessages";
import { TRANSCRIPT_TAIL_LIMIT } from "./hooks/useTranscriptState";
import type { OpencodeMessage, ProgressRecord, QuestionRequest, TruncationView, VoiceNoteRecord } from "../shared/types";
import {
  turnInfoFromView,
  createEntryMotionState,
  updateEntryMotion,
  formatDuration,
  formatTokens,
  scrollElementToTail,
  classifyFollowOnScroll,
  isUpwardScrollGesture,
  createUserScrollIntent,
  hasUserScrollIntent,
  releaseUserScrollIntent,
  type EntryMotionState,
  type LiveTurn,
  workingIndicatorLabel,
  canonicalMediaToDraw,
} from "./chatUtils";

// ===== Virtuoso context =====
//
// Virtuoso's Header/Footer/List components receive their data through the
// `context` prop (passed once to <Virtuoso>). This keeps their identities
// stable at module scope so Virtuoso doesn't remount them on every parent
// render, while still letting them read the live tail state (todos, question
// cards, the working indicator) and the load-earlier state.

export type TranscriptContext = {
  running: boolean;
  liveTurn: LiveTurn | null;
  /** Live session-progress record (BET-790/791), if any. */
  progress?: ProgressRecord | null;
  /** The run of tool calls at the very tail of a running turn, shown (and
   *  expandable) in the working line rather than inline. */
  toolGroup?: ToolGroup | null;
  showThinking?: boolean;
  showLoadEarlier: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
  activeTodos: Array<Record<string, unknown>> | null;
  onDismissTodos?: () => void;
  questions: QuestionRequest[];
  onReplyQuestion: (q: QuestionRequest, answers: string[][]) => void | Promise<void>;
  onRejectQuestion: (q: QuestionRequest) => void | Promise<void>;
  // The plan_exit card (the Build/Delegate/Keep-planning ask), rendered in the
  // tail the same way as question cards. Built by ChatPanel (closures over the
  // plan data + session); Transcript just mounts it.
  planCard?: React.ReactNode;
  // The server-path handoff cards (ready / failed / preparing), rendered in the
  // tail right after the todo checklist. Built by ChatPanel over the session's
  // pinned handoff records.
  handoffCards?: React.ReactNode;
  // A continued agent conversation's "Earlier part" fold, rendered at the very top of the transcript (above "Load earlier messages").
  earlierPart?: React.ReactNode;
  // A focused topic's header (the focus line, "Earlier, in …", its card when no reply shows it), rendered at the very top of the transcript.
  topicsHeader?: React.ReactNode;
  // BET-837: the pending voice-note row (upload/transcribe in flight) renders
  // here — after the message list, before the working indicator. When it
  // resolves into a real note it lands as a VoicePlayer on its message row.
  pendingVoiceNote?: PendingVoiceNote | null;
  onRetryVoiceNote?: (noteId: string) => void;
};

// ===== The reading inset =====
//
// NEVER put horizontal padding on the <Virtuoso> root. Virtuoso renders its
// viewport as `position: absolute` sized against the scroller's PADDING box:
// with `padding-inline: 48px` on the scroller the viewport computes to
// `left: 48px; right: -48px; width: <clientWidth>`. The left inset survives,
// the RIGHT inset is cancelled, every row is 2×inset too wide, and the
// scroller's own `overflow-x: hidden` clips the overhang — which reads as
// "text cut off at the right edge with no margin" (measured 2026-08-07:
// scroller clientWidth 1183 vs true content width 1087, scrollWidth 1268).
// Padding was correct on the hand-rolled block scroller this replaced; it is
// not on a Virtuoso root. The inset therefore lives on the IN-FLOW children —
// List, Header, Footer — where padding behaves normally, and where it also
// gives the hover timestamp its gutter instead of letting it overflow.
// Shared empty block list: a message absorbed into an earlier tool run draws
// nothing, and a stable reference keeps its memo'd MessageRow still.
const NO_BLOCKS: Block[] = [];
const NO_NAMES: SourceNames = new Map();

type TopicExtras = ReadonlyArray<TopicExtra>;

// The inputs `isRenderableRow` needs for one message. Pure, so both the live
// `visibleMessages` memo and the load-earlier prediction (which runs it over a
// FRESH layout / turn map) can share it and list their real dependencies.
function rowContext(
  m: OpencodeMessage,
  blocksByMessage: Map<string, Block[]>,
  turns: TranscriptProps["turnInfo"],
  finishes: TranscriptProps["finishByMessageId"],
  media: TranscriptProps["mediaByMessageId"],
  widgets: TranscriptProps["widgetsByMessageId"],
  liveMediaHandles: ReadonlySet<string>,
  steps: StepsByMessage = NO_STEPS,
) {
  return {
    blocks: blocksByMessage.get(m.info.id),
    hasSteps: steps.has(m.info.id),
    hasMedia: media.has(m.info.id) || canonicalMediaToDraw(m.view?.media, liveMediaHandles).length > 0,
    hasWidget: widgets.has(m.info.id),
    hasFooter:
      turns.get(m.info.id)?.turnDurationMs != null || finishes.get(m.info.id) != null || m.view?.truncation != null,
  };
}

// Padding (not margin: Virtuoso measures item boxes, margins would desync its
// size cache) that tops a row up from the list's --block-gap to --turn-gap.
const TURN_START_PAD: React.CSSProperties = {
  paddingTop: "calc(var(--turn-gap) - var(--block-gap))",
};

const TRANSCRIPT_INSET: React.CSSProperties = {
  paddingInline: "var(--transcript-inset)",
};

// ===== List (spacing) =====
//
// Preserves the reading-column layout: messages laid out as a flex column with
// `--block-gap` between rows, plus the reading inset. A turn is usually
// SEVERAL rows (opencode writes one assistant message per step), so the
// between-turns `--turn-gap` cannot be the list's gap — it would push apart
// the steps of one reply as if they were separate turns. Rows that open a new
// turn add the difference themselves (TURN_START_PAD, below).
//
// NEVER set paddingTop / paddingBottom / paddingBlock / padding here.
// react-virtuoso writes the virtualization offsets into THIS element's inline
// style (`paddingTop: offsetTop`, `paddingBottom: offsetBottom`); overwriting
// them makes the list report a box shorter than its content, and the Footer is
// then drawn inside the last rendered row (the "loader overlaps the last
// message" bug). The transcript's vertical breathing room lives on Header and
// Footer instead, where padding is ours to set.
export const TranscriptList = forwardRef<HTMLDivElement, ListProps>(function TranscriptList(
  props,
  ref,
) {
  const { style, children, ...rest } = props;
  return (
    <div
      ref={ref}
      {...rest}
      style={{
        ...style,
        display: "flex",
        flexDirection: "column",
        gap: "var(--block-gap)",
        maxWidth: "100%",
        ...TRANSCRIPT_INSET,
      }}
    >
      {children}
    </div>
  );
});

// ===== Header: Load earlier =====
//
// The slim centered "Load earlier messages" button shown once a tail-first
// fetch has filled the list (>= TRANSCRIPT_TAIL_LIMIT) and the full history
// hasn't been loaded yet. On click it pulls the WHOLE transcript.
//
// Shared additively between the main transcript (which passes the current
// tail state from its Virtuoso context) and TaskCard's child transcript
// (which passes a per-child bound context) — one component, never forked.
// The main transcript's prepend is preserved via Virtuoso's firstItemIndex;
// the child's lives inline inside the parent's card (see TaskCard).
export type LoadEarlierHeaderProps = {
  showLoadEarlier: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
};
export function LoadEarlierHeader({
  showLoadEarlier,
  loadingEarlier,
  onLoadEarlier,
}: LoadEarlierHeaderProps) {
  if (!showLoadEarlier) return null;
  return (
    <div className="flex justify-center py-3">
      <Button
        type="button"
        tone="default"
        onClick={onLoadEarlier}
        disabled={loadingEarlier}
      >
        {loadingEarlier ? "Loading…" : "Load earlier messages"}
      </Button>
    </div>
  );
}

// Virtuoso Header adapter: Virtuoso invokes its Header component with the
// TranscriptContext (the `context` prop), so bridge it to the shared
// LoadEarlierHeader's discrete props. Carries the reading inset because
// Virtuoso renders Header OUTSIDE the List (see TRANSCRIPT_INSET); the shared
// component stays inset-free so TaskCard can render it inside an already-
// inset column.
const LoadEarlier = ({ context }: { context: TranscriptContext }) => (
  <div style={{ ...TRANSCRIPT_INSET, paddingTop: "var(--sp-6)" }}>
    {context.topicsHeader && <ErrorBoundary><div className="pb-3">{context.topicsHeader}</div></ErrorBoundary>}
    {context.earlierPart && <ErrorBoundary><div className="pb-3">{context.earlierPart}</div></ErrorBoundary>}
    <LoadEarlierHeader
      showLoadEarlier={context.showLoadEarlier}
      loadingEarlier={context.loadingEarlier}
      onLoadEarlier={context.onLoadEarlier}
    />
  </div>
);

// The live "working" indicator (BET-677). A real status line at the tail of
// the transcript, rendered only while a turn is in flight: the loader, a
// present-tense verb, the elapsed time ticking once per second, and the
// turn's tokens so far. It mounts and unmounts (animated by CardMount) rather
// than reserving a permanent slot, so the idle transcript collapses to zero
// extra height — the opposite of the pre-BET-664 reserved-band design. Lives
// in the virtualized footer (BET-679) so it sits at the tail and scrolls with
// the conversation. Deliberately presentational: `running` comes from the
// event stream, `liveTurn` (the trailing turn's metrics) from computeLiveTurn
// — this component only renders.
export function WorkingIndicator({
  running,
  liveTurn,
  progress,
  toolGroup = null,
  showThinking = false,
}: {
  running: boolean;
  liveTurn: LiveTurn | null;
  progress?: ProgressRecord | null;
  /** The tool run at the tail of the running turn, if any. When set the line
   *  reports it (live tool headline / run summary) and expands its cards. */
  toolGroup?: ToolGroup | null;
  showThinking?: boolean;
}) {
  // Re-render (and thus re-read the clock during render) once per second so
  // the elapsed label advances on its own. The component is only mounted
  // while running — CardMount unmounts it when idle — so no ticker runs
  // between turns.
  useClockTick(WORKING_TICK_MS);
  // Work modes: a turn in flight is the breathing logo; the circling loader stays for short loads (UI build plan §2.2 #7).
  const workModes = useWorkModes();
  // Keyed by the run's id and shared with ToolGroupRow: when the run settles
  // inline, the list the user opened here stays open there.
  const [expanded, toggleExpanded] = useGroupExpanded(toolGroup?.id ?? null);
  const hasTurn = liveTurn != null;
  // presentVerbFor returns the bare present tense (no ellipsis); the "…" is
  // appended by workingIndicatorLabel, exactly as before BET-791.
  const verb = hasTurn ? presentVerbFor(liveTurn.verbSeedId) : "Working";
  const elapsed = hasTurn ? formatDuration(nowMs() - liveTurn.startedAt) : "";
  const tokens = hasTurn ? liveTurn.tokens : 0;
  // A model-authored label is content; the generic verb is chrome. When a
  // WORKING progress record names the step, render the label as its own
  // headline span (text-text font-medium) and the `· 3/5 · 4m 12s · 18k` run
  // faint mono right of it — the mockup [C8] split. Only `working` ever does
  // this: `blocked` yields to its card, `done`/`failed` to the turn ending.
  const useModelLabel =
    progress?.state === "working" && !!progress.label && progress.label.trim().length > 0;

  // What the line says. `headline` is the emphasised part (text-text), `meta`
  // the faint run after it; `failed` is the red count of failed tool calls.
  let headline: string | null = null;
  let meta: string;
  let failed = 0;
  const clock = [elapsed, tokens > 0 ? formatTokens(tokens) : ""].filter(Boolean);
  // The run's summary is the box's (`toolGroup.view`); a box without runs sends only the stand-in group, which says no more
  // than the turn verb (no live label, no counts).
  const summary = toolGroup && !toolGroup.fallback ? toolGroup.view : null;
  if (summary) failed = summary.failed;
  if (summary?.live) {
    // A tool is executing: it IS the headline ("Editing Transcript.tsx…"). A
    // model progress label yields the headline to it and moves into the meta.
    headline = `${summary.live.label}…`;
    const parts = [
      useModelLabel ? progress.label : "",
      summary.calls > 1 ? `${summary.calls} tools` : "",
      ...clock,
    ].filter(Boolean);
    meta = parts.length > 0 ? `· ${parts.join(" · ")}` : "";
  } else if (summary && !useModelLabel) {
    // Thinking between tools: today's verb, plus what the run did so far.
    meta = [`${verb}…`, summary.label, ...clock].join(" · ");
  } else if (useModelLabel) {
    // Today's progress rendering, unchanged (a tool run, if any, is idle).
    headline = progress.label;
    meta = workingIndicatorLabel({ progress, fallbackVerb: verb, elapsed, tokens });
  } else {
    meta = hasTurn
      ? workingIndicatorLabel({ progress, fallbackVerb: verb, elapsed, tokens })
      : "Working…";
  }

  const content = (
    <>
      {workModes ? <StatusLogo state="run" /> : <MantaLoader />}
      {headline != null && (
        <span className="text-text font-medium truncate min-w-0">{headline}</span>
      )}
      {meta && <span className="text-text-faint text-meta">{meta}</span>}
      {failed > 0 && <span className="text-danger text-meta whitespace-nowrap">· {failed} failed</span>}
      {toolGroup && <DisclosureChevron open={expanded} />}
    </>
  );

  return (
    <CardMount show={running} k="working">
      <div className="manta-working-indicator shrink-0">
        {toolGroup ? (
          <button
            type="button"
            onClick={toggleExpanded}
            aria-expanded={expanded}
            title={expanded ? "Hide tool calls" : "Show tool calls"}
            className="flex items-center gap-2 max-w-full text-left"
          >
            {content}
          </button>
        ) : (
          <div className="flex items-center gap-2">{content}</div>
        )}
        {toolGroup && (
          <CardMount show={expanded} k="working-tools">
            <ToolActivityList group={toolGroup} showThinking={showThinking} />
          </CardMount>
        )}
      </div>
    </CardMount>
  );
}

/**
 * One question card of the tail. A press shows "Sending…" / "Dismissing…" and disables both buttons in the same render, before the handler's call is
 * made, and the card stays that way until the call is over: a second press is impossible, not ignored. A card that is answered leaves the list while
 * it is busy; one that stays (the call failed: the send-error line says why) is pressable again.
 */
function PendingQuestionCard({ q, onReply, onReject }: { q: QuestionRequest; onReply: TranscriptContext["onReplyQuestion"]; onReject: TranscriptContext["onRejectQuestion"] }) {
  const [busy, setBusy] = useState<"submit" | "dismiss" | null>(null);
  const press = (kind: "submit" | "dismiss", call: () => void | Promise<void>) => {
    setBusy(kind);
    void Promise.resolve()
      .then(call)
      .finally(() => setBusy(null));
  };
  return <QuestionCard request={q} busy={busy} onReply={(answers) => press("submit", () => onReply(q, answers))} onReject={() => press("dismiss", () => onReject(q))} />;
}

// ===== Footer: transcript tail =====
//
// Renders everything that appeared after the message rows inside the old
// scroller: the working indicator (BET-677), the live todo checklist, and the
// pending question cards. They scroll with the conversation instead of sitting
// in a shrink-0 row above the input (see the comment history in the old
// Transcript for the design decision — anchoring them at the tail keeps them at
// the bottom of the transcript in every state).
export function TranscriptTail({ context }: { context: TranscriptContext }) {
  return (
    // Inset + bottom breathing room: Virtuoso renders Footer OUTSIDE the List,
    // so it needs its own copy of the reading inset (see TRANSCRIPT_INSET) and
    // the trailing gap the scroller's now-removed padding used to imply.
    <div
      style={{
        ...TRANSCRIPT_INSET,
        // The tail is a stacked column and owns the spacing between its own
        // children — the working row, the todo checklist and the question
        // cards — exactly like TranscriptList owns the gap between message
        // rows. Do NOT push this back onto a child as a margin: a child-owned
        // gap disappears with that child (the working row unmounts when the
        // turn ends, and its margin used to take the whole tail's spacing with
        // it) and only ever spaces one side.
        display: "flex",
        flexDirection: "column",
        gap: "var(--block-gap)",
        // `gap` only applies BETWEEN children, so the gap to the last message
        // row above is padding on the container. It is needed because Virtuoso
        // renders Footer OUTSIDE List, so the List's flex gap never crosses
        // into here. Unconditional on purpose — one code path, no "does the
        // tail have content" branch that would have to fight CardMount's
        // 220ms exit animation.
        paddingTop: "var(--block-gap)",
        paddingBottom: "var(--sp-6)",
      }}
    >
      {(context.pendingVoiceNote != null) && (
        <PendingVoiceRow
          pending={context.pendingVoiceNote}
          onRetry={(id) => context.onRetryVoiceNote?.(id)}
        />
      )}
      <WorkingIndicator
        running={context.running}
        liveTurn={context.liveTurn}
        progress={context.progress}
        toolGroup={context.toolGroup}
        showThinking={context.showThinking}
      />
      {context.activeTodos && context.activeTodos.length > 0 && (
        <ActiveTodos todos={context.activeTodos} onDismiss={context.onDismissTodos} />
      )}
      {context.handoffCards && (
        <ErrorBoundary>
          {context.handoffCards}
        </ErrorBoundary>
      )}
      {context.questions.length > 0 && (
        <div className="flex flex-col" style={{ gap: "var(--block-gap)" }}>
          {context.questions.map((q) => (
            // A malformed question payload must not kill the app — each card
            // gets its own boundary so a bad card degrades to an inline error
            // while its siblings still render.
            <ErrorBoundary key={q.id}>
              <PendingQuestionCard q={q} onReply={context.onReplyQuestion} onReject={context.onRejectQuestion} />
            </ErrorBoundary>
          ))}
        </div>
      )}
      {/* The plan_exit card renders in the tail exactly like the question cards
          above — same chrome, same scroll-with-the-conversation placement (it
          used to be pinned in the card stack). */}
      {context.planCard && (
        <ErrorBoundary>
          {context.planCard}
        </ErrorBoundary>
      )}
    </div>
  );
}

export type TranscriptProps = {
  messages: OpencodeMessage[];
  virtuosoRef: React.RefObject<VirtuosoHandle>;
  // Tail-first loading. ChatPanel forwards its sessionId, messages setter and
  // the shared loadedAll ref so "Load earlier" can pull the full history and
  // Virtuoso can anchor-preserve the user's scroll position via firstItemIndex.
  sessionId: string;
  setMessages: React.Dispatch<React.SetStateAction<OpencodeMessage[] | null>>;
  loadedAllRef: React.MutableRefObject<boolean>;
  taskContextValue: TaskContextValue;
  showThinking: boolean;
  running: boolean;
  liveTurn: LiveTurn | null;
  /** Live session-progress record (BET-790/791), if any. */
  progress: ProgressRecord | null;
  // Whether the user is actually viewing this panel. App.tsx keeps every
  // ChatPanel mounted and hides the inactive ones with display:none. Entry
  // motion is gated on this — a turn landing in a hidden panel is absorbed as
  // history, not slid in when the user switches to it (updateEntryMotion's
  // third arg). See the comment on `updateEntryMotion` in chatUtils.
  isActive: boolean;
  activeTodos: Array<Record<string, unknown>> | null;
  onDismissTodos?: () => void;
  questions: QuestionRequest[];
  // Per-message derived lookups (all memoized at ChatPanel scope so the
  // React.memo on MessageRow isn't defeated by fresh object identities).
  turnInfo: Map<
    string,
    {
      turnDurationMs: number | null;
      turnTokens: number | null;
      verbSeedId: string | null;
    }
  >;
  finishByMessageId: Map<string, TruncationView>;
  userCommandInfo: Map<string, { name: string; arguments: string; inline?: true }>;
  voiceNoteByMessageId: Map<string, VoiceNoteRecord>;
  // BET-1148: messageID → inline media entry (from the `media` bus events),
  // memoized at ChatPanel scope like the other per-message maps.
  mediaByMessageId: Map<string, import("./chatUtils").MediaEntry>;
  // BET-1325: messageId → inline widget entry (from the `widget` bus events),
  // memoized at ChatPanel scope. Mirrors mediaByMessageId.
  widgetsByMessageId: Map<string, import("./chatUtils").WidgetEntry>;
  pendingVoiceNote: PendingVoiceNote | null;
  onRetryVoiceNote: (noteId: string) => void;
  onReplyQuestion: (q: QuestionRequest, answers: string[][]) => void | Promise<void>;
  onRejectQuestion: (q: QuestionRequest) => void | Promise<void>;
  // The plan_exit card, mounted in the tail (see TranscriptContext.planCard).
  planCard?: React.ReactNode;
  // The running / uncertain / failed background-run cards (v2-next N5), built
  // by ChatPanel from the job store. Each is anchored after the row that was
  // current when its job started (anchorBackgroundCards), like a tool call — it
  // does not follow the tail; the sidebar row is the live view of the job.
  backgroundCards?: ReadonlyArray<BackgroundCard>;
  // Handoff cards, mounted in the tail after the todo checklist (see TranscriptContext.handoffCards).
  handoffCards?: React.ReactNode;
  // The continued conversation's "Earlier part" fold (see TranscriptContext.earlierPart).
  earlierPart?: React.ReactNode;
  // Topics in the project chat (consolidated work, phase 3): one memoized object, or undefined = the chat as without topics. The
  // transcript filters its DATA with it and draws its extras OUTSIDE the memoized MessageRow.
  topics?: TopicsTranscript;
  // What the chat already knows about the senders of its background messages (schedule / routine / hook names, cadences), keyed by
  // `nameKey(kind, ref)`. One memoized Map from ChatPanel; absent = the row names its kind only.
  backgroundNames?: SourceNames;
  // The Virtuoso scroll container, published upward so ChatPanel's
  // scrollToTail can address the real bottom (Footer included).
  scrollerElRef: React.MutableRefObject<HTMLElement | null>;
  // Whether the transcript is following the tail. Read (never written) by the
  // growth handler; ChatPanel owns it. See setFollowing there.
  followingRef: React.MutableRefObject<boolean>;
  // Called with the new follow state when a scroll event decides one.
  onFollowingChange: (following: boolean) => void;
  // The shared entry-motion state (owned by ChatPanel, registered to here and
  // to useTranscriptState's reconcile path). Using the parent's ref keeps the
  // reconcile registration and the render fold on the SAME state object.
  motionStateRef: React.MutableRefObject<EntryMotionState | null>;
  // Filled by Transcript with a message-id → visible-row locator (see
  // locateVisibleRow). ChatPanel's jump-to-message paths read it; null until
  // the first render. Optional: surfaces with no jump-to-message don't
  // pass one.
  rowLocatorRef?: React.MutableRefObject<((messageId: string) => RowLocation | null) | null>;
};

/** The transcript, inside what the new conversation shares with its rows (its project, its tasks; nothing read with the switch off). */
export function Transcript(props: TranscriptProps) {
  const workModes = useWorkModes();
  return (
    <WorkChatProvider sessionId={props.sessionId} enabled={workModes}>
      <TranscriptBody {...props} />
    </WorkChatProvider>
  );
}

function TranscriptBody({
  messages,
  virtuosoRef,
  sessionId,
  setMessages,
  loadedAllRef,
  taskContextValue,
  showThinking,
  running,
  liveTurn,
  progress,
  isActive,
  activeTodos,
  onDismissTodos,
  questions,
  turnInfo,
  finishByMessageId,
  userCommandInfo,
  voiceNoteByMessageId,
  mediaByMessageId,
  widgetsByMessageId,
  pendingVoiceNote,
  onRetryVoiceNote,
  onReplyQuestion,
  onRejectQuestion,
  planCard,
  backgroundCards,
  handoffCards,
  earlierPart,
  topics,
  backgroundNames = NO_NAMES,
  scrollerElRef,
  followingRef,
  onFollowingChange,
  motionStateRef,
  rowLocatorRef,
}: TranscriptProps) {
  // Entry motion (transcript-motion). A message that arrives while the user is
  // watching animates in; a transcript they merely LOADED does not. The whole
  // gate lives in `updateEntryMotion` (chatUtils, pure + tested) — see the
  // comment there for the two invariants (primed / sticky) and the two earlier
  // bugs that made this feature fire on history and never on new messages.
  //
  // The state lives in the parent-provided ref (shared with useTranscriptState,
  // which registers reconciled ids against the same object) rather than a
  // local one. Held in a ref, not state: it must not schedule a render, and
  // folding the current message list into it during render is idempotent.
  motionStateRef.current ??= createEntryMotionState();
  const entryMotion = updateEntryMotion(
    motionStateRef.current,
    messages.map((m) => ({ id: m.info.id, role: m.info.role })),
    isActive,
  );

  // BET-874: Virtuoso must never be handed a row that renders nothing — a
  // zero-height item poisons its size cache (scroll jitter, wrong extents,
  // bad scrollToIndex). Filter the list ONCE so every delivered item is one
  // that MessageRow actually draws. `isRenderableMessage` is the single source
  // of truth, shared with MessageRow's own guard.
  //
  // The predicate is `isRenderableRow` — the SAME one MessageRow guards with —
  // over the tool-run layout: an assistant row is drawn only when it owns
  // blocks (text, or the collapsed line of a run that STARTS in it), media, a
  // widget, or a turn footer / truncation badge. A message a run spilled into
  // owns nothing and must not occupy a slot.
  const layoutRef = useRef<TranscriptLayout | null>(null);
  // The box's run values (rev-merged by runEpoch.ts) and whether this box has them at all.
  const runMap = useRunMap(sessionId);
  const runsCapability = useBoxCapability("transcript-runs-1");
  const runsAvailable = runsCapability === false ? false : null;
  const layout = useMemo(() => {
    const next = layoutTranscript(messages, {
      running,
      showThinking,
      runs: runMap.runs,
      minGen: runMap.minGen,
      runsAvailable,
    });
    // Stabilized so unchanged messages keep the SAME block arrays: MessageRow
    // is React.memo'd and fresh arrays per streaming delta would re-render
    // every row (AGENTS.md "Transcript row memoization").
    layoutRef.current = stabilizeLayout(layoutRef.current, next);
    return layoutRef.current;
  }, [messages, running, showThinking, runMap, runsAvailable]);

  // Work modes (P6): with the switch on a finished reply is bare text and its tool runs are told by ONE "N steps" line (work/stepSummary.ts). The layout
  // above stays whole (the working line, jump-to-message and the run map read it); `drawBlocks` is what rows draw and what the row predicate sees. Both
  // derived values are stable by content, so the memoized rows keep their props. Off: `drawBlocks` IS the layout's map and nothing else differs.
  const workModes = useWorkModes();
  const stripCache = useRef(new WeakMap<Block[], Block[]>());
  const drawBlocks = useMemo(
    () => (workModes ? withoutToolBlocks(layout.blocksByMessage, stripCache.current) : layout.blocksByMessage),
    [workModes, layout],
  );
  const stepsRef = useRef<StepsByMessage | null>(null);
  const stepsByMessage = useMemo<StepsByMessage>(() => {
    if (!workModes) return NO_STEPS;
    stepsRef.current = stabilizeSteps(stepsRef.current, computeSteps(messages, layout.blocksByMessage, { running }));
    return stepsRef.current;
  }, [workModes, messages, layout, running]);

  // Work modes: the compact artifact card under the reply that delivers it (work/artifactMatch.ts). Stable by content, and drawn beside the memoized row (like a background card), never as one of its props.
  const projectArtifacts = useProjectArtifacts();
  const artifactsRef = useRef<ArtifactsByMessage | null>(null);
  // the jobs of this conversation in the job store, as one primitive (a poll that changes nothing here changes nothing)
  const storedJobIds = useStore((s) => (workModes ? Object.values(s.jobs).filter((j) => j.parentSessionID === sessionId).map((j) => j.id).sort().join(",") : ""));
  const artifactsByMessage = useMemo<ArtifactsByMessage>(() => {
    if (!workModes) return NO_ARTIFACTS;
    const jobIds = conversationJobIds(messages, storedJobIds ? storedJobIds.split(",") : []);
    artifactsRef.current = stabilizeArtifacts(artifactsRef.current, matchArtifacts(messages, projectArtifacts, { sessionId, jobIds }));
    return artifactsRef.current;
  }, [workModes, messages, projectArtifacts, sessionId, storedJobIds]);

  // Every live media handle in the session: a canonical card for the same handle is not drawn a second time.
  const liveMediaHandles = useMemo(() => {
    const set = new Set<string>();
    for (const entry of mediaByMessageId.values()) if (entry.handle) set.add(entry.handle);
    return set;
  }, [mediaByMessageId]);

  const drawnMessages = useMemo(
    () =>
      messages.filter((m) =>
        isRenderableRow(
          m,
          rowContext(
            m,
            drawBlocks,
            turnInfo,
            finishByMessageId,
            mediaByMessageId,
            widgetsByMessageId,
            liveMediaHandles,
            stepsByMessage,
          ),
        ),
      ),
    [messages, drawBlocks, stepsByMessage, turnInfo, finishByMessageId, mediaByMessageId, widgetsByMessageId, liveMediaHandles],
  );
  // Topics (consolidated work, phase 3): a selected topic shows only its messages, and a background result drawn inside a topic's card is
  // not also a row. This filters Virtuoso's DATA; it never reaches a memoized row. Without topics this IS the list above.
  const topicFocusIds = topics?.focusIds ?? null;
  const topicHiddenIds = topics?.hiddenIds;
  const visibleMessages = useMemo(
    () => applyTopicFilter(drawnMessages, topicFocusIds, topicHiddenIds),
    [drawnMessages, topicFocusIds, topicHiddenIds],
  );

  // Background messages (docs/screens/background-messages): a user message the box says a program sent is drawn as one source row with Manta's
  // reply folded under it. The list Virtuoso draws is `rows`: the messages left standing, a background row standing for its reply too. This
  // is data only; the folded replies are drawn by the row, never as rows of their own. Without a recorded origin (an older box) `rows` IS
  // `visibleMessages` and nothing below differs from a chat without them.
  // (`questions` is a fresh array on every panel render, so the memo is keyed by the ids themselves.)
  const askingKey = questions.map((q) => q.tool?.messageID ?? "").filter(Boolean).join("|");
  const askingMessageIds = useMemo(() => new Set(askingKey ? askingKey.split("|") : []), [askingKey]);
  const planRef = useRef<BackgroundPlan | null>(null);
  const bgPlan = useMemo(() => {
    planRef.current = stabilizePlan(planRef.current, planBackground(visibleMessages, { askingMessageIds }));
    return planRef.current;
  }, [visibleMessages, askingMessageIds]);
  const rows = bgPlan.rows;
  const replyDrawing = useMemo<ReplyDrawing>(
    () => ({ showThinking, turnInfo, finishByMessageId, mediaByMessageId, widgetsByMessageId, liveMediaHandles, blocksByMessage: drawBlocks, stepsByMessage }),
    [showThinking, turnInfo, finishByMessageId, mediaByMessageId, widgetsByMessageId, liveMediaHandles, drawBlocks, stepsByMessage],
  );

  const backgroundByRowRef = useRef<Map<string, BackgroundCard[]>>(new Map());
  const backgroundByRow = useMemo(() => {
    const next = anchorBackgroundCards(backgroundCards ?? [], rows, backgroundByRowRef.current);
    backgroundByRowRef.current = next;
    return next;
  }, [backgroundCards, rows]);

  // Rows that open a new turn: the role changes from the row above (prompt →
  // reply, reply → next prompt). Consecutive assistant rows are steps of ONE
  // reply and sit at --block-gap, like blocks inside a single message.
  const turnStartIds = useMemo(() => {
    const ids = new Set<string>();
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].info.role !== rows[i - 1].info.role) {
        ids.add(rows[i].info.id);
      }
    }
    return ids;
  }, [rows]);

  // A message folded into a background row is drawn by that row: the row id and index the rest of this component addresses it by.
  const locateRow = useCallback(
    (messageId: string): RowLocation | null => {
      const at = locateVisibleRow(messageId, messages, visibleMessages, layout);
      if (!at) return null;
      const rowId = bgPlan.anchorOf.get(at.rowId) ?? at.rowId;
      let found: RowLocation | null = at;
      if (rowId !== at.rowId || rows !== visibleMessages) {
        const index = rows.findIndex((m) => m.info.id === rowId);
        found = index < 0 ? null : { index, rowId };
      }
      // Inside a folded background block the jump must also open it (the caller decides whether this jump is one that should).
      const rev = found ? revealFor(bgPlan, at.rowId) : null;
      if (!found || !rev) return found;
      return {
        ...found,
        reveal: () => {
          for (const key of rev.open) setGroupExpanded(key, true);
          return rev.target;
        },
      };
    },
    [messages, visibleMessages, layout, bgPlan, rows],
  );

  // Hand ChatPanel a way to turn a message id into the row that draws it. The
  // jump-to-message paths (artifacts panel, ⌘F) address MESSAGES, but Virtuoso's
  // data is `visibleMessages`, which drops every tool-only message absorbed into
  // a run. Re-pointed on every render so it always closes over the current
  // layout and list; ChatPanel only calls it from event handlers.
  if (rowLocatorRef) {
    rowLocatorRef.current = locateRow;
  }

  // Topics: what hangs under a reply, and the "Since you were here" divider, each placed on the VISIBLE row that draws its message (a reply
  // absorbed into a tool run has no row of its own). Plain lookups, built once per change — never an object literal inside the row map.
  const topicExtrasByRow = useMemo(() => {
    const out = new Map<string, TopicExtras>();
    if (!topics || topics.extras.size === 0) return out;
    for (const [messageId, list] of topics.extras) {
      const at = locateRow(messageId);
      if (!at) continue;
      const prev = out.get(at.rowId);
      out.set(at.rowId, prev ? [...prev, ...list] : list);
    }
    return out;
  }, [topics, locateRow]);
  const sinceRowId = useMemo(() => (topics?.since ? (locateRow(topics.since.messageId)?.rowId ?? null) : null), [topics, locateRow]);

  // Load earlier (tail → full history) via Virtuoso's firstItemIndex. Prepending
  // is Virtual's anchor-preservation mechanism: lowering firstItemIndex by the
  // number of prepended rows keeps the user's scroll position without any
  // scrollHeight/scrollTop math (the old applyFullHistory restore is deleted).
  const [firstItemIndex, setFirstItemIndex] = useState(1_000_000);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const onLoadEarlier = () => {
    if (loadingEarlier) return;
    setLoadingEarlier(true);
    opencodeMessagesTracked(sessionId, { view: true })
      .then((newMessages: OpencodeMessage[]) => {
        loadedAllRef.current = true;
        // Anchor the scroll shift on VISIBLE rows: prepended rows that render
        // nothing must not count toward the firstItemIndex shift, or the
        // anchor is off by the number of hidden prepended rows (BET-874).
        // "Visible" means the same row predicate as above, applied to a fresh
        // layout of the full history (a tool run can now start in a prepended
        // message and absorb rows that were visible before).
        const fresh = getRunMap(sessionId);
        const nextLayout = layoutTranscript(newMessages, {
          running,
          showThinking,
          runs: fresh.runs,
          minGen: fresh.minGen,
          runsAvailable,
        });
        const nextTurns = turnInfoFromView(newMessages);
        // With the steps line the rows are the ones it leaves: predict with the same derived blocks and lines (a prepended tool-only row is not a row).
        const nextBlocks = workModes ? withoutToolBlocks(nextLayout.blocksByMessage, stripCache.current) : nextLayout.blocksByMessage;
        const nextSteps = workModes ? computeSteps(newMessages, nextLayout.blocksByMessage, { running }) : NO_STEPS;
        // NOTE: the media / widget / finish maps used below only cover the
        // messages loaded SO FAR, so a prepended message's media or widget row
        // can't be predicted here. That is why the shift is anchored on the id
        // of the row that was first on screen (its index in the new visible
        // list) and NOT on a count difference between the two visible lists:
        // a run starting in a prepended message can absorb rows that were
        // visible before, so the two lists differ in more than the prepended
        // rows. Do not "simplify" this back to `next.length - current.length`.
        const nextVisible = applyTopicFilter(
          newMessages.filter((m) =>
            isRenderableRow(
              m,
              rowContext(
                m,
                nextBlocks,
                nextTurns,
                finishByMessageId,
                mediaByMessageId,
                widgetsByMessageId,
                liveMediaHandles,
                nextSteps,
              ),
            ),
          ),
          topicFocusIds,
          topicHiddenIds,
        );
        // Rows prepended = how many now sit before the row that was first on
        // screen. Falls back to the count difference if that row got absorbed
        // into a run that now starts earlier.
        // The list Virtuoso holds is the planned rows (background messages folded), so the anchor is measured in those.
        const nextRows = planBackground(nextVisible, { askingMessageIds }).rows;
        const anchorId = rows[0]?.info.id;
        const anchorIdx = anchorId
          ? nextRows.findIndex((m) => m.info.id === anchorId)
          : -1;
        const prepended =
          anchorIdx >= 0 ? anchorIdx : nextRows.length - rows.length;
        // Same state-update batch (React 18 auto-batches in promise callbacks):
        // the data and the firstItemIndex shift must land together so Virtuoso
        // treats the new rows as pre-pended, not appended.
        setMessages(newMessages);
        setFirstItemIndex((f) => f - prepended);
      })
      .catch(() => { /* non-fatal — keep the tail; the button can be retried */ })
      .finally(() => setLoadingEarlier(false));
  };

  const virtuosoContext: TranscriptContext = {
    running,
    liveTurn,
    progress,
    toolGroup: layout.trailing,
    showThinking,
    showLoadEarlier:
      !loadedAllRef.current && messages.length >= TRANSCRIPT_TAIL_LIMIT,
    loadingEarlier,
    onLoadEarlier,
    activeTodos,
    onDismissTodos,
    questions,
    onReplyQuestion,
    onRejectQuestion,
    planCard,
    handoffCards,
    earlierPart,
    topicsHeader: topics?.header,
    pendingVoiceNote,
    onRetryVoiceNote,
  };

  // Anchor the initial view to the newest turn. A chat transcript opens at the
  // tail. `initialTopMostItemIndex: "LAST"` would do this declaratively, but
  // that prop renders zero rows under react-virtuoso's VirtuosoMockContext
  // (jsdom) that the harness tests rely on — an imperative mount scroll to the
  // last index is functionally equivalent and mock-compatible. `alignToBottom`
  // additionally bottom-aligns content shorter than the viewport. Fires only on
  // the 0→non-empty (or clear→repopulate) transition; refetches and load-earlier
  // prepends are handled by followOutput / firstItemIndex.
  const hasMessages = visibleMessages.length > 0;
  useEffect(() => {
    if (!hasMessages) return;
    virtuosoRef.current?.scrollToIndex({ index: "LAST", align: "end" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMessages]);

  // Topics: on open, scroll to "Since you were here" instead of the tail — once per divider (its token), and only while the user has not
  // scrolled yet (the transcript is still following the tail it opened at). Detaches the follow explicitly so the next streamed chunk
  // does not pull it back; "Jump to latest" works as always. Once the scroll has finished the divider flashes (scroll-completion-effects).
  const sinceScrolled = useRef<string | null>(null);
  const sinceToken = topics?.scrollToSinceToken ?? null;
  useEffect(() => {
    if (!sinceToken || !hasMessages || sinceScrolled.current === sinceToken) return;
    if (!followingRef.current) {
      sinceScrolled.current = sinceToken;
      return;
    }
    const at = topics?.since ? locateRow(topics.since.messageId) : null;
    if (!at) return;
    sinceScrolled.current = sinceToken;
    onFollowingChange(false);
    virtuosoRef.current?.scrollToIndex({ index: at.index, align: "start", behavior: "auto" });
    const scroller = scrollerElRef.current;
    void scrollSettled(scroller).then(() => {
      scroller?.querySelector<HTMLElement>('[data-testid="since-divider"]')?.setAttribute("data-arrived", "");
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sinceToken, hasMessages, visibleMessages]);

  // The transcript's ONLY auto-follow. `totalListHeightChanged` fires whenever
  // the scrollable content changes height for ANY reason — a new message row,
  // a tool card growing as its output streams, the Footer's working indicator
  // animating open (Virtuoso's totalListHeight sums header + footer + list, so
  // one signal covers all of it). This replaces `followOutput`, which fired
  // only on item-COUNT changes and therefore missed every one of those.
  //
  // The write is doubled across a frame on purpose. Virtuoso publishes
  // `totalListHeightChanged` from its size stream — synchronously, inside the
  // ResizeObserver tick — while the list padding that carries part of that
  // height is React state and lands on a later commit. So the `scrollHeight`
  // the first write reads can still be the pre-growth one, leaving the
  // transcript parked short of the real tail; the rAF write runs after the
  // commit has painted and lands on it. Both are guarded on the follow state,
  // so a user who scrolls up in between is not yanked back.
  const stickToTail = useCallback(() => {
    if (!followingRef.current) return;
    scrollElementToTail(scrollerElRef.current);
    requestAnimationFrame(() => {
      if (!followingRef.current) return;
      scrollElementToTail(scrollerElRef.current);
    });
  }, [followingRef, scrollerElRef]);

  // The user's intent, and the only thing that can stop the follow.
  //
  // Two signals, deliberately separate: WHERE the scroller is (the scroll
  // event) and WHETHER the user put it there (an input event). Content growth
  // fires no scroll event at all, and the scroll events Virtuoso fires for its
  // own corrections carry no input — so neither can detach the transcript.
  // See classifyFollowOnScroll for why the second signal had to be added.
  useEffect(() => {
    const el = scrollerElRef.current;
    if (!el) return;
    const intent = createUserScrollIntent();
    let prevScrollTop = el.scrollTop;
    let touchY: number | null = null;
    const mark = (ev?: Event) => {
      intent.lastInputAt = Date.now();
      if (!ev) return;
      let touchDeltaY: number | undefined;
      if (ev.type === "touchstart" || ev.type === "touchmove") {
        const y = (ev as TouchEvent).touches?.[0]?.clientY;
        if (ev.type === "touchmove" && touchY != null && y != null) touchDeltaY = y - touchY;
        touchY = y ?? null;
      }
      if (isUpwardScrollGesture(ev as WheelEvent & KeyboardEvent, el, touchDeltaY)) onFollowingChange(false);
    };
    // Every pointer-driven scroll (thumb drag, click-to-page in the track,
    // drag-select autoscroll) holds a button for the scrolls it causes; a
    // click does not scroll at all while held. That, NOT where the press
    // landed, is the discriminator — see releaseUserScrollIntent for the
    // measurement that ruled out the geometric one under overlay scrollbars.
    const onPointerDown = () => {
      intent.pointerDown = true;
      intent.pointerScrolled = false;
    };
    const onPointerUp = () => releaseUserScrollIntent(intent, Date.now());
    const onScroll = () => {
      if (intent.pointerDown) intent.pointerScrolled = true;
      const next = classifyFollowOnScroll(
        el,
        prevScrollTop,
        hasUserScrollIntent(intent, Date.now()),
      );
      prevScrollTop = el.scrollTop;
      if (next !== null) onFollowingChange(next);
    };
    el.addEventListener("wheel", mark, { passive: true });
    el.addEventListener("touchstart", mark, { passive: true });
    el.addEventListener("touchmove", mark, { passive: true });
    // Only reachable when focus is INSIDE the transcript (a "Load earlier"
    // button, a link in a message) — during a turn it normally sits in the
    // composer, which is outside this scroller and scrolls nothing. Kept
    // because that focused case is real and the listener is free.
    el.addEventListener("keydown", mark);
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("scroll", onScroll, { passive: true });
    // On window, not the scroller: a scrollbar drag routinely ends with the
    // pointer somewhere else entirely.
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      el.removeEventListener("wheel", mark);
      el.removeEventListener("touchstart", mark);
      el.removeEventListener("touchmove", mark);
      el.removeEventListener("keydown", mark);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [hasMessages, onFollowingChange, scrollerElRef]);

  return (
    // Wrap in reducedMotion="user" so framer-motion disables every chat entry
    // animation for users who prefer reduced motion — the library-native
    // replacement for the old `prefers-reduced-motion` CSS blocks.
    <MotionConfig reducedMotion="user">
      {/* BET-680 step 5: the "Welcome" empty state fades out (0.15s) when the
          first message arrives instead of being hard-replaced. It renders
          INSTEAD of the virtualized list; the populated list below stays OUT
          of the AnimatePresence so Virtuoso's lifecycle is untouched. */}
      <AnimatePresence initial={false}>
        {!hasMessages && (
          <motion.div
            key="empty"
            className="flex-1 min-h-0 flex flex-col"
            initial={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ type: "tween", duration: MOTION_FAST }}
          >
            {/* Empty state: full width, matching the populated flow below so
                both states share a left edge (BET-646).

                It sits at the BOTTOM of the empty transcript, right above the
                composer — the transcript grows upward from the composer, so the
                first line of a conversation must start where every later line
                will be, not stranded at the top of an empty panel. `mt-auto` in
                a flex column is what does it: unlike `justify-end` it survives
                on a scroll container (a taller-than-viewport child stays
                reachable) and, unlike `min-height:100%`, it needs no percentage
                to resolve against the flex-sized parent. */}
            <div
              className="flex-1 overflow-y-auto overflow-x-hidden flex flex-col"
              style={{
                padding: "var(--sp-6) 0",
                marginBottom: "var(--sp-2)",
                paddingInline: "var(--transcript-inset)",
              }}
            >
              <div className={topics?.firstUse && !topics.focusIds ? "my-auto flex flex-col" : "mt-auto flex flex-col"} style={{ gap: "var(--block-gap)" }}>
                {topics?.focusIds ? (
                  topics.header && <ErrorBoundary>{topics.header}</ErrorBoundary>
                ) : topics?.firstUse ? (
                  <FirstUse projectName={topics.firstUse.projectName} />
                ) : (
                  <div className="text-text-faint">
                    <span style={{ color: "var(--accent)" }}>✻</span>{" "}
                    Welcome. Type a message below to start.
                  </div>
                )}
                {/* A background run can be the very first thing a session does;
                    its card must not wait for a first message to exist. */}
                {backgroundCards && backgroundCards.length > 0 && (
                  <ErrorBoundary>{workModes ? <RunStatusLines cards={backgroundCards} /> : <BackgroundRunCards cards={backgroundCards} />}</ErrorBoundary>
                )}
                {handoffCards && <ErrorBoundary>{handoffCards}</ErrorBoundary>}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {hasMessages && (
        // BET-646 (supersedes BET-413/BET-637's single-edge goal): the transcript
        // runs the full width of the session panel by owner decision — inset from
        // each edge, no measure cap, no centring. The vertical sp-6 padding and
        // horizontal --transcript-inset live on the Virtuoso root (inside the
        // scroller, so they scroll with it, exactly as the old container's own
        // padding did).
        <TaskContext.Provider value={taskContextValue}>
          {/* Defensive boundary around the whole transcript body: a single */}
          {/* MessageRow / card that throws must not white out the app. */}
          <ErrorBoundary>
            <Virtuoso<OpencodeMessage, TranscriptContext>
              ref={virtuosoRef}
              className="flex-1 overflow-x-hidden max-w-full"
              // NO padding here — Virtuoso's absolute viewport ignores it and
              // the right inset is cancelled (see TRANSCRIPT_INSET). The inset
              // and the vertical breathing room live on List/Header/Footer.
              // `marginBottom` is safe (it is outside the scroller box) and is
              // the gap between the transcript and the composer.
              style={{ marginBottom: "var(--sp-2)" }}
              data={rows}
              context={virtuosoContext}
              computeItemKey={(_, m) => m.info.id}
              itemContent={(_, m) => {
                // cmdInfo comes from `userCommandInfo` (memoized at panel
                // scope on [messages, commandByMessageId, commands]).
                // O(1) Map lookup here means MessageRow can be React.memo'd
                // without keystrokes invalidating the prop reference.
                const cmdInfo =
                  m.info.role === "user"
                    ? userCommandInfo.get(m.info.id) ?? null
                    : null;
                const voiceNote =
                  m.info.role === "user"
                    ? voiceNoteByMessageId.get(m.info.id) ?? null
                    : null;
                const block = bgPlan.blocks.get(m.info.id);
                const row = block ? (
                  <BackgroundBlockRow block={block} names={backgroundNames} drawing={replyDrawing} />
                ) : (
                  <MessageRow
                    msg={m}
                    showThinking={showThinking}
                    turnDurationMs={turnInfo.get(m.info.id)?.turnDurationMs ?? null}
                    turnTokens={turnInfo.get(m.info.id)?.turnTokens ?? null}
                    verbSeedId={turnInfo.get(m.info.id)?.verbSeedId ?? null}
                    truncation={finishByMessageId.get(m.info.id) ?? m.view?.truncation ?? null}
                    commandInfo={cmdInfo}
                    voiceNote={voiceNote}
                    media={
                      m.info.role === "user"
                        ? null
                        : mediaByMessageId.get(m.info.id) ?? null
                    }
                    liveMediaHandles={liveMediaHandles}
                    widget={
                      m.info.role === "user"
                        ? null
                        : widgetsByMessageId.get(m.info.id) ?? null
                    }
                    entering={entryMotion.entering.has(m.info.id)}
                    blocks={drawBlocks.get(m.info.id) ?? NO_BLOCKS}
                    steps={stepsByMessage.get(m.info.id) ?? null}
                  />
                );
                // Always wrapped, so a row whose turn-start status flips (an
                // earlier row loads or settles) restyles instead of remounting.
                const bg = backgroundByRow.get(m.info.id);
                const delivered = artifactsByMessage.get(m.info.id);
                // Topics (phase 3): the divider, the ⋯ and the extras sit beside the memoized row, never inside it.
                const topicExtras = topics ? topicExtrasByRow.get(m.info.id) : undefined;
                return (
                  <div className={topics ? "manta-topic-row relative" : undefined} style={turnStartIds.has(m.info.id) ? TURN_START_PAD : undefined}>
                    {topics?.since && sinceRowId === m.info.id && <SinceDivider label={topics.since.label} />}
                    {row}
                    {topics?.canMove && m.info.role === "user" && !m.info.optimistic && <MoveMenu sessionId={topics.sessionId} messageId={m.info.id} />}
                    {topicExtras && (
                      <TopicRowExtras extras={topicExtras} sessionId={topics!.sessionId} resultParts={topics!.resultParts} embedResults={topics!.embedResults} />
                    )}
                    {bg && (
                      <div style={{ marginTop: "var(--block-gap)" }}>
                        <ErrorBoundary>{workModes ? <RunStatusLines cards={bg} /> : <BackgroundRunCards cards={bg} />}</ErrorBoundary>
                      </div>
                    )}
                    {delivered && (
                      <ErrorBoundary>
                        <ChatArtifactCards rows={delivered} />
                      </ErrorBoundary>
                    )}
                  </div>
                );
              }}
              scrollerRef={(el) => {
                scrollerElRef.current = el as HTMLElement | null;
              }}
              totalListHeightChanged={stickToTail}
              firstItemIndex={firstItemIndex}
              alignToBottom
              increaseViewportBy={{ top: 600, bottom: 200 }}
              components={{
                Header: LoadEarlier,
                Footer: TranscriptTail,
                List: TranscriptList,
              }}
            />
          </ErrorBoundary>
        </TaskContext.Provider>
      )}
    </MotionConfig>
  );
}
