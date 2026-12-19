// ===== Tool call + assistant part rendering =====
//
// Extracted from ChatPanel.tsx (M0.5). Renders assistant message parts and the
// per-tool body views:
//   - AssistantPart: switches on part.type (text / reasoning / tool / patch /
//     file) and delegates tool parts to ToolCall.
//   - ToolCall: switches on the tool name and dispatches to a *Body renderer,
//     wrapped in the ToolCard primitive (BET-636).
//   - ToolOutput / UnifiedDiff / Collapsible*: shared output presenters.
//   - TaskCard: the subagent card (extracted to ./TaskCard, BET-636), which
//     renders the child transcript inline using MessageRow (an intentional
//     module cycle that is safe because both references are used only at
//     render time).

import { memo, useContext, useState } from "react";
import { motion } from "framer-motion";
import { MESSAGE_IN_ENTER, MESSAGE_IN_IDLE } from "./chatMotion";
import type { OpencodePart } from "../shared/types";
import { toolTitle } from "../shared/opencodeV2.mjs";
import { filePartViewToEntry, resolveToolOutput } from "./chatUtils";
import { type ToolState } from "./chatShared";
import { renderMarkdown } from "./MarkdownBody";
import { Linkified, FileLink } from "./Linkified";
import { displayPath, toolArgPath } from "./pathLinks";
import { useResolvedPath } from "./usePathResolution";
import { ExplorerOwnerContext } from "./explorer/ownerContext";
import {
  BashBody,
  GlobBody,
  GrepBody,
  ReadBody,
  ToolOutput,
  UnifiedDiff,
  WebFetchBody,
} from "./ToolBodies";
import { ToolCard } from "./ToolCard";
import { MediaBody } from "./MediaBody";
import { OutputWell } from "./OutputWell";
import { TaskCard } from "./TaskCard";
import { BackgroundResultCard } from "./BackgroundCards";
import { TopicOutcomeCard, isTopicOutcomePart } from "./topics/OutcomeCard";
import { isBackgroundResultPart, type BackgroundResultPart } from "./backgroundRun";
import { ResultStatusLine } from "./work/TaskStatusLine";
import { useWorkModes } from "./work/workModes";
import { CardMount } from "./components/CardMount";
import { HandoffToolCard } from "./HandoffParts";
import { isHandoffToolPart } from "./handoff";
import { RoutineToolCard } from "./RoutineRunParts";
import { routineToolKind } from "./routineToolParts";
import { AgentChangeCard } from "./AgentChangeCard";
import { isAgentChangePart } from "./agentChange";
import { ChatTaskToolPart } from "./ChatTaskCards";
import { isChatTaskStartPart } from "./chatTask";

// Terse `+38 −4` summary of an Edit/Write/MultiEdit diff, matching the spec's
// right-hand meta (`.tool-h .r`). `+N` in ok, `−N` in danger, each omitted
// when zero. The minus is U+2212 MINUS SIGN, matching the diff renderer's
// existing convention. The meta slot's own internal spacing separates them.
export function formatFileDiff(additions: number, deletions: number): React.ReactNode {
  return (
    <>
      {additions > 0 && <span className="text-ok">+{additions}</span>}
      {deletions > 0 && <span className="text-danger">−{deletions}</span>}
    </>
  );
}

// Memoized so re-renders of a memo'd MessageRow whose parts haven't
// changed identity don't re-render every child part (and re-tokenize
// every code block). `part` references are stable across renders
// because the messages array uses object spread for updates and
// unchanged parts keep their identity. `first` and `showThinking` are
// primitives. Safe to use the default shallow comparator.
export const AssistantPart = memo(function AssistantPart({
  part,
  showThinking,
  entering = false,
  defaultExpanded = false,
  at = null,
}: {
  part: OpencodePart;
  showThinking: boolean;
  // When the message that holds the part was written (ms): the status line of a finished job says when it came in. A primitive, so the memo holds.
  at?: number | null;
  // Open the tool card's body on first render. Used for a run with exactly one
  // tool call, whose card should be one click away from its output/diff.
  defaultExpanded?: boolean;
  // True when the parent message ARRIVED while the user was watching, so this
  // part pops in as it appears. Every part of a live message does the SAME
  // animation (MESSAGE_IN) — a streaming text reply pops like the prompt,
  // and a tool card pops the same way — so a turn assembles itself in one
  // consistent visual language. A loaded transcript passes false and stays
  // still (`initial={false}` → nothing moves).
  entering?: boolean;
}) {
  const body = renderAssistantPart(part, showThinking, defaultExpanded, at);
  if (body == null) return null;
  // The motion goes on an ALWAYS-PRESENT wrapper rather than the part's own
  // root because the roots are shared primitives (ToolCard, OutputWell) that
  // deliberately expose no className escape hatch. Keeping the element type
  // stable (never swapping a plain div for a motion.div) means React never
  // unmounts the card subtree, so the pop plays once at mount and a settling
  // turn (or canonical refetch) can never replay it or throw away a part's
  // local expanded state.
  return (
    <motion.div
      // Test hook: present exactly when this part is animating (live), so the
      // history-still gate is assertable without depending on framer-motion
      // internals or a real CSS class.
      data-motion={entering ? "part" : undefined}
      {...(entering ? MESSAGE_IN_ENTER : MESSAGE_IN_IDLE)}
    >
      {body}
    </motion.div>
  );
});

/** A finished background run: today's card, or with the switch on a status line that expands on its own (work/TaskStatusLine.tsx). Only this part asks for the switch, not every part of every reply. */
function BackgroundResult({ part, at }: { part: BackgroundResultPart; at: number | null }) {
  return useWorkModes() ? <ResultStatusLine part={part} at={at} /> : <BackgroundResultCard part={part} />;
}

function renderAssistantPart(
  part: OpencodePart,
  showThinking: boolean,
  defaultExpanded = false,
  at: number | null = null,
): React.ReactElement | null {
  if (part.type === "text") {
    const text = (part.text ?? "").replace(/^\n+|\n+$/g, "");
    if (!text) return null;
    // Per the spec (.amsg) the assistant text is plain paragraphs at the
    // reading size with no leading gutter — the old `●` bullet column is gone
    // (BET-637), so the markdown body sits flush with the reading column.
    return <div className="break-words text-text">{renderMarkdown(text)}</div>;
  }

  if (part.type === "reasoning") {
    const text = (part.text ?? "").replace(/^\n+|\n+$/g, "");
    if (!text) return null;
    // Hidden entirely by default — the running indicator already signals
    // that thinking happened. Ctrl+O reveals the full content for debugging
    // or curiosity. No placeholder when collapsed.
    if (!showThinking) return null;
    return (
      <div className="whitespace-pre-wrap break-words text-text-muted italic">
        <div className="flex">
          <span className="select-none w-4 shrink-0">
            <span style={{ color: "var(--accent)", opacity: 0.6 }}>✻ </span>
          </span>
          <div className="flex-1 min-w-0 flex flex-col" style={{ gap: "var(--sp-1)" }}>
            <div className="text-text-faint not-italic">Thinking…</div>
            <div>
              <Linkified text={text} />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (part.type === "tool") {
    // Auto-handoff (§3): the agent's `handoff` tool call IS the handoff card.
    if (isHandoffToolPart(part)) return <HandoffToolCard part={part} />;
    // Routines: a COMPLETED routine_create / routine_update / routine_report call is a card (R5 / R3).
    if (routineToolKind(part) != null) return <RoutineToolCard part={part} />;
    return <ToolCall part={part} verbose={showThinking} defaultExpanded={defaultExpanded} />;
  }

  // A finished background run (v2-next N4): a command / skill / `task`
  // subagent that ran in its own session and posted its result back here.
  if (isBackgroundResultPart(part)) {
    return <BackgroundResult part={part} at={at} />;
  }

  // A topic's outcome (consolidated work, phase 3): the box posts the part with the topic id only; the card draws from the thread.
  if (isTopicOutcomePart(part)) {
    return <TopicOutcomeCard topicId={part.topicId} />;
  }

  // Patch (savepoint after one or more file edits): show the files touched.
  //
  // CARD, NOT A FLAT ROW. These three tail cases (patch / file / unrecognized
  // part) used to render as bare `⎿ …` mono rows on the page background —
  // the pre-BET-636 flat-list style. Next to a transcript where every machine
  // action is a bordered card, a mono row of absolute paths hanging under the
  // last card reads as tool output that escaped its container. They are the
  // same kind of thing as a tool call, so they get the same chrome.
  if (part.type === "patch") {
    return <PatchCard part={part} />;
  }

  // File reference (attached file in a prompt, or returned by a tool). An
  // image/video file part renders the shared MediaBody (BET-1148) — the media
  // IS the result, so it shows inline rather than collapsing to a header-only
  // card. Any other mime keeps today's header-only card: filename + mime is
  // the whole of it. Deliberately NO chevron for the non-media case, for the
  // same reason as the unrecognized-part fallback below: there is no body to
  // reveal, and a disclosure whose expanded state repeats its own header is
  // worse than no disclosure at all.
  if (part.type === "file") {
    const filename = String((part as Record<string, unknown>).filename ?? "");
    const mime = String((part as Record<string, unknown>).mime ?? "");
    // The box marks an image/video file part (`part.view.media`); an older box sends no mark, so it stays a file card.
    const media = filePartViewToEntry(part);
    if (media) {
      return <MediaBody entry={media} />;
    }
    return <ToolCard tone="ok" name="File" arg={`${filename || "(file)"}${mime ? ` · ${mime}` : ""}`} />;
  }

  // Unrecognized part: a card with no body. Deliberately NO chevron — a
  // disclosure that reveals nothing is worse than none.
  return <ToolCard name={part.type} />;
}

// Patch (savepoint after one or more file edits): the list of files touched.
// Collapsible + collapsed-by-default, exactly like a tool call — there is NO
// minimum-lines gate; even a one-file patch starts collapsed.
const PatchCard = memo(function PatchCard({ part }: { part: OpencodePart }) {
  const files = ((part as Record<string, unknown>).files as string[] | undefined) ?? [];
  const [expanded, setExpanded] = useState(false);
  const toggle = () => setExpanded((v) => !v);
  const hasBody = files.length > 0;
  return (
    <ToolCard
      tone="ok"
      name="Patch"
      arg={files.length === 0 ? undefined : `${files.length} file${files.length === 1 ? "" : "s"}`}
      copyText={files.join("\n")}
      expanded={hasBody ? expanded : undefined}
      onToggle={hasBody ? toggle : undefined}
    >
      {hasBody && expanded && (
        <OutputWell variant="attached">
          {files.map((f) => (
            <div key={f} className="whitespace-pre-wrap break-all text-text-muted">
              {f}
            </div>
          ))}
        </OutputWell>
      )}
    </ToolCard>
  );
});

// ===== Tool call rendering =====
//
// One `ToolCall` switches on `state.input.tool` and dispatches to per-tool
// body renderers. Each body is small enough to inline; the shared header —
// the status dot, tool name + argument and the status/diff meta — lives in the
// ToolCard primitive (BET-636).
//
// Add a new tool: write a `<ToolnameBody>` function, add a case in the switch.
// Falls back to GenericBody when the tool is unrecognized.

// Manta's `agent_change` call is a card drawn from the box's record (Agents Phase 4), not a generic tool card.
export const ToolCall = memo(function ToolCall({
  part,
  verbose,
  defaultExpanded = false,
}: {
  part: OpencodePart;
  verbose: boolean;
  // Initial disclosure state. Only read on mount; the user's clicks own it after.
  defaultExpanded?: boolean;
}) {
  if (isAgentChangePart(part)) return <AgentChangeCard part={part} />;
  // an agent's `agent_start_task` call: the starting card while it runs, the refusal in plain words, nothing once its task's card exists
  if (isChatTaskStartPart(part)) return <ChatTaskToolPart part={part} />;
  return <StandardToolCall part={part} verbose={verbose} defaultExpanded={defaultExpanded} />;
});

const StandardToolCall = memo(function StandardToolCall({
  part,
  verbose,
  defaultExpanded = false,
}: {
  part: OpencodePart;
  verbose: boolean;
  defaultExpanded?: boolean;
}) {
  const rawTool = String((part as Record<string, unknown>).tool ?? "tool");
  // Title-case: "edit" → "Edit", "todo_write" → "TodoWrite".
  const toolName = rawTool
    .split(/[_-]/)
    .map((t) => (t ? t[0].toUpperCase() + t.slice(1) : t))
    .join("");
  const state = ((part as Record<string, unknown>).state ?? {}) as ToolState;
  const meta = state.metadata ?? {};
  const filediff = meta.filediff as
    | { additions?: number; deletions?: number }
    | undefined;
  // Pre-extract diff text (used by Edit/Write/MultiEdit).
  const diffText =
    typeof meta.diff === "string"
      ? (meta.diff as string)
      : typeof (meta.filediff as Record<string, unknown> | undefined)?.patch === "string"
        ? ((meta.filediff as Record<string, unknown>).patch as string)
        : null;

  // A card is never blank while its input exists: the server sets `state.title`,
  // and this derives the same text for a part that arrived without one.
  const title = state.title || toolTitle(rawTool, state.input) || undefined;
  const status = state.status;
  const tone = status === "completed" ? "ok" : status === "error" ? "error" : "running";
  const summary =
    filediff && (filediff.additions || filediff.deletions)
      ? formatFileDiff(filediff.additions ?? 0, filediff.deletions ?? 0)
      : null;
  const running = status != null && status !== "completed";
  const metaNode =
    summary != null || running
      ? (
          <>
            {summary}
            {running && <span>{status}</span>}
          </>
        )
      : undefined;

  // What the header's copy button yields: the diff for an edit, otherwise the
  // tool's output (live `metadata.output` included, so a long-running command
  // is copyable mid-run). `task` is excluded — its body is a nested card whose
  // content is a whole child transcript, not one copyable blob.
  const copyText =
    rawTool === "task" ? "" : (diffText ?? resolveToolOutput(state));

  // Tool-call cards are collapsible and start collapsed: the body (diff /
  // output) is hidden behind the disclosure header until the user expands it.
  const [expanded, setExpanded] = useState(defaultExpanded);
  const toggle = () => setExpanded((v) => !v);

  // Read / Edit / Write / MultiEdit / apply_patch / List: the path comes from
  // the tool INPUT. It is a link only once the box confirms it exists in home
  // (a just-created file links after the tool finishes and the path is re-asked).
  const owner = useContext(ExplorerOwnerContext);
  const argRaw = toolArgPath(rawTool, state);
  const resolved = useResolvedPath(owner, argRaw);
  const argPath =
    owner && argRaw && resolved ? (
      <FileLink
        abs={resolved.abs}
        text={displayPath(argRaw, owner.cwd)}
        kind={resolved.kind}
        owner={owner}
        mono
      />
    ) : undefined;

  return (
    <div className="flex flex-col" style={{ gap: "var(--block-gap)" }}>
      <ToolCard
        tone={tone}
        name={toolName}
        arg={title}
        argPath={argPath}
        meta={metaNode}
        copyText={copyText || undefined}
        expanded={expanded}
        onToggle={toggle}
      >
        <CardMount show={expanded} k={part.id}>
          <ToolBody tool={rawTool} state={state} diffText={diffText} verbose={verbose} />
        </CardMount>
      </ToolCard>
    </div>
  );
});

function ToolBody({
  tool,
  state,
  diffText,
  verbose,
}: {
  tool: string;
  state: ToolState;
  diffText: string | null;
  verbose: boolean;
}) {
  // Edit/Write/MultiEdit: prefer the unified diff (lives in metadata.diff).
  if (diffText) return <UnifiedDiff text={diffText} />;

  // Per-tool body. Default fall-through is the generic output well.
  switch (tool) {
    case "read":
      return <ReadBody state={state} verbose={verbose} />;
    case "bash":
      return <BashBody state={state} verbose={verbose} />;
    case "glob":
      return <GlobBody state={state} />;
    case "grep":
      return <GrepBody state={state} verbose={verbose} />;
    // The checklist has exactly ONE renderer: the ActiveTodos card at the tail
    // of the transcript. `MessageRow`'s part filter already drops todowrite
    // parts, so this case is normally unreachable — it stays as a belt-and-
    // braces guard so that if the filter ever changes, a todowrite call falls
    // through to NOTHING rather than to the default generic-output well, which
    // would dump the raw todo JSON into the transcript under a second,
    // divergent treatment. (There used to be a real TodoWriteBody here that
    // drew the same list with a different glyph set — `◐ ☒ ☐` vs the card's
    // marks — and struck through completed items when the card did not.)
    case "todowrite":
    case "todo_write":
      return null;
    case "webfetch":
    case "web_fetch":
      return <WebFetchBody state={state} />;
    case "task":
      return <TaskCard state={state} />;
    default: {
      // Unknown tool — show output (if any) as a generic block. Falls back to
      // the live metadata.output stream while running so any long-running tool
      // surfaces progress, not just bash/grep/read.
      const output = resolveToolOutput(state);
      return output ? <ToolOutput output={output} /> : null;
    }
  }
}

