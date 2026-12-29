// The wire shapes of the work-modes reads (docs/superpowers/specs/2026-12-18-work-modes-backend.md §3–§6), as the box answers them.
// Types only: the screens, httpApi and the demo fixtures share these, so a field the box renames fails the typecheck here first.
// Sentences are built on the client from `SentenceFacts` (workWords.mjs); the box returns facts, never prose.

import type { SentenceFacts } from "./workWords.mjs";

export type { SentenceFacts };

export type WorkStatusState = "needs-you" | "failed" | "blocked" | "on-track" | "quiet";

/** The pill's explanation table: one row per state, the matched one marked, with this project's counts. */
export type StatusBlock = {
  state: WorkStatusState;
  rule: Array<{ state: WorkStatusState; matched: boolean; counts: Record<string, number> }>;
};

/** `work:counts` — the sidebar's badges and project glyphs. */
export type WorkCounts = {
  version: number;
  box: { needs: number; ready: number };
  projects: Record<string, { status: WorkStatusState; needs: number; ready: number; running: number }>;
};

/** `work:home` — the Home cards. `strip` is runs finished per hour for the last 24 hours. */
export type WorkHome = {
  version: number;
  box: { needs: number; ready: number; facts: SentenceFacts };
  projects: Array<{ slug: string; name: string; status: WorkStatusState; facts: SentenceFacts; strip: number[] }>;
};

/**
 * A failed task being recovered (capability `failure-recovery-1`; spec 2026-12-23 failed-tasks §8). Its raw `status` stays `failed`.
 * `text` is the words after "Recovering · ", written by the box; with `step: "retry-at"` the client adds the time `at` in the user's zone. An
 * unknown `step` is drawn as "look".
 */
export type Recovery = {
  state: "recovering" | "asking" | "acting";
  step: "resume" | "retry" | "retry-at" | "slot" | "check" | "look" | "answer";
  at?: number;
  text: string;
  /** `asking`: the question it is in (`NeedsYou.itemWaits[].waitId`). */
  waitId?: string;
};

export type NowRow = {
  recovery?: Recovery;
  itemId: string;
  number: number;
  title: string;
  runs: number;
  agent: string | null;
  agentName: string | null;
  /** The model the run is on, once the box knows it (what Auto picked included); null until then. */
  model: string | null;
  /** Present (true) when Auto routed the run: the client may write "Sonnet 5.5 (auto)". Absent for a model the caller named. */
  auto?: boolean;
  startedAt: number;
  line: string | null;
  step: string | null;
  jobId: string | null;
  sessionId: string | null;
};

export type NextRow = {
  /** `open` is no longer sent: an item with no step label is not in Next (it stays readable through `work:activity` and `work:item`). */
  kind: "queued" | "open" | "scheduled" | "wait";
  /** `queued` rows: what the task waits for: a free `slot` of the box (its run is made), or the tracker's own `start` of its step. */
  queuedFor?: "slot" | "start";
  itemId?: string;
  number?: number;
  title: string;
  agent?: string;
  model?: string | null;
  at?: number;
  waitKind?: "plan" | "budget" | "slots";
  /** `wait` rows: `count` is THIS project's tasks (`project`), never the box's. */
  scope?: "project";
  project?: string;
  provider?: string;
  count?: number;
};

/** `failedRetried`: failures a later run of the same task has started again (going, queued or waiting) with nothing passed yet. Absent on an older box. */
export type EarlierCounts = { shipped: number; checks: number; decisions: number; failed: number; failedThenPassed: number; failedRetried?: number };

/** `work:project` — the whole Overview body in one call. */
export type WorkProject = {
  project: string;
  version: number;
  status: StatusBlock;
  facts: SentenceFacts;
  lastLookedAt: number | null;
  earlier: {
    since: number;
    counts: EarlierCounts;
    names: { kind: keyof EarlierCounts; items: Array<{ itemId: string; number: number; title: string }>; more: number };
    total: number;
  } | null;
  now: NowRow[];
  next: NextRow[];
};

export type ActivityKind = "shipped" | "run-ended" | "run-started" | "answered" | "asked" | "created" | "closed" | "artifact" | "request" | "check";

export type ActivityRow = {
  at: number;
  kind: ActivityKind;
  itemId?: string;
  number?: number;
  title: string;
  agent?: string;
  agentName?: string;
  model?: string | null;
  /** `run-started` / `run-ended`: true when Auto routed the run (`model` is then the model that actually ran, when known). */
  auto?: boolean;
  status?: "done" | "failed" | "stopped";
  artifactId?: string;
  requestId?: string;
  /** The run the row is about (`run-started`, `run-ended`): a conversation matches its tasks on it. Absent on an older box. */
  jobId?: string;
  /** ≤ 140 characters: a report line, an answer label, the request title. For a failed `run-ended`, the run's raw end reason (`workWords.failureReason` words it). */
  text?: string;
  /** A failed `run-ended`: how long the run went, ms (the time-limit reason says it). Absent on an older box. */
  durationMs?: number;
  /** A failed `run-ended` whose failure still STANDS (the status rule's own test): what the person can do about it. `run-again` only when the box can start it again. Absent on an older box and on any other row. */
  actions?: FailureAction[];
};

/**
 * What can be done about a failed task. `resume`: a task a conversation handed over picks its failed job up where it stopped (same session, worktree and branch), offered first and only while the
 * job's session and working folder still exist and the run had started. `run-again`: a tracker task's run queued again, or a handed-over task's hand-off started again as a new run.
 * (Reconnect, for a lost login, is a link to Settings the client decides from the reason; the box has nothing to do for it.)
 */
export type FailureAction = "resume" | "run-again" | "drop";

/** `work:activity` input: a keyset page of the merged feed, a window of at most 7 days. */
export type WorkActivityInput = { project: string; after?: number; before?: number; cursor?: string | null; limit?: number };
export type WorkActivity = { rows: ActivityRow[]; nextCursor: string | null };

export type ArtifactKind = "text" | "link" | "file" | "report" | "page";
export type ArtifactAction = "copy" | "open" | "download" | "read";

export type ArtifactRow = {
  id: string;
  project: string;
  projectName: string;
  itemId?: string;
  number?: number;
  /** The run that made it and the session it was made in (the task's own, or Manta's when Manta made it): a conversation shows an artifact under its reply only when one of these is its own. Absent on an older box. */
  jobId?: string;
  sessionId?: string;
  /** A routine's report: the run it is the report of, and its routine (the Schedules page with that run selected). Absent on every other row, and on a box that predates it. */
  runId?: string;
  routineId?: string;
  /** A routine's report: the routine's name as the box has it now (the row leads with it). Absent when the box doesn't know the routine, and on a box that predates it. */
  routineName?: string;
  /** A research report (or page): its task saved an entry in the research library. `sourceCount` is the entry's count when the report was delivered ("Research · 6 sources"). Absent on every other row, and on a box that predates it. */
  research?: { sourceCount: number };
  kind: ArtifactKind;
  source: string;
  title: string;
  preview?: string;
  action: ArtifactAction;
  url?: string;
  size?: number;
  expiresAt?: number;
  agent?: string;
  agentName?: string;
  model?: string | null;
  createdAt: number;
  seenAt?: number;
  dismissedAt?: number;
  ready: boolean;
};

export type ArtifactsReady = { rows: ArtifactRow[]; counts: { byProject: Record<string, number>; total: number }; projectNames?: Record<string, string> };

export type ArtifactsAllInput = { projects?: string[]; kinds?: ArtifactKind[]; before?: string | null; limit?: number; includeOlder?: boolean };
export type ArtifactsAll = {
  rows: ArtifactRow[];
  nextCursor: string | null;
  counts: { byProject: Record<string, number>; byKind: Record<string, number> };
  /** The name of each project in `counts.byProject` and `rows`. Absent on a box that predates it, and when the box couldn't read them. */
  projectNames?: Record<string, string>;
};

export type ArtifactAvailability = "available" | "expired" | "missing";

/** What the context engine wrote for an artifact (backend spec §2.8). */
export type ArtifactContextText = { what: string; why: string; request: { quote: string; messageRef: string } | null; whatToDo: string; nextWaits?: string };
/** What it wrote for a decision (backend spec §5.2). Every option label is one of the question's own. */
export type QuestionContextText = {
  ledHere: Array<{ at: string; text: string }>;
  rule?: string;
  options: Array<{ label: string; cost?: string; effect: string; recommended: boolean }>;
  /** Absent on a failure's question where the box's records don't say. */
  ifItWaits?: string;
};
/** The label "The agent's own words": the fallback when nothing was written (or could be). `agentOwn` is null when even that was unavailable. */
export type FallbackContextText = { agentOwn: string | null };
export type ContextSource = { kind: string; ref: string; at: number | null };

/**
 * The stored block of the context engine (src/server/work/contextText.mjs `read`), as `needs:context` and `artifacts:get` return it. `pending` means it is not
 * written yet: `text` is null and the caller shows the agent's own words at once. `stale` means the item moved since: the old text is shown, labelled so.
 */
export type ContextBlock<T = ArtifactContextText | QuestionContextText> = {
  state: "written" | "fallback" | "pending";
  text: T | FallbackContextText | null;
  sources: ContextSource[];
  writtenAt: number | null;
  stale: boolean;
};

/**
 * `page`: an HTML page artifact (only on a `page` row). `url` is what the frame loads (null when the box has no published address); `version` counts from 1 (the oldest); `versions` lists every
 * version of the same title, newest first, each readable with `artifacts:get {id}`; `latestId` is the newest. `feedback` are the spots the agent marked (`data-feedback`), read when the page was stored.
 */
export type ArtifactPage = {
  url: string | null;
  /** The same for every version of one page (its title in its project or task), different for any other page: what an unsent note is kept under. */
  lineage: string;
  version: number;
  latestId: string;
  versions: Array<{ id: string; version: number; createdAt: number; changes?: string }>;
  /** What the agent said is different from the previous version, for this one: plain text. Absent on v1, and from a box that predates it. */
  changes?: string;
  feedback: Array<{ id: string; ask?: string }>;
  /** What the page declared its own controls show (spec 2026-12-28-visual-mockups.md §3). Absent on a page that declares nothing. */
  views?: PageViews;
  answers?: { n: number; text: string }[];
};

export type PageViews = {
  choices: Array<{ name: string; label: string; values: Array<{ value: string; label: string; shows?: string }> }>;
  actions: Array<{ name: string; label: string; when?: Record<string, string>; shows?: string }>;
};

/**
 * The "Research library" block of a research report: the entry its task saved, as the library has it NOW. `ok`: the entry (`status` fresh / stale by its shelf life, `thin` when it rests on too few independent
 * sources; `findings` are the public ones with the quote the box checked against the fetched page and an http(s) link; `privateFindings` counts the ones that rest on a private source, never listed;
 * `checkedBy` is the agent that saved it). `missing`: the library no longer has that exact entry (an entry saved again under the same topic is another entry).  `unavailable`: the library couldn't be read.
 */
export type ArtifactResearch =
  | {
      state: "ok";
      id: string;
      topic: string;
      scope: "global" | "project";
      status: "fresh" | "stale";
      thin: boolean;
      ageDays: number;
      checkedAt: string;
      checkedBy: string | null;
      sourceCount: number;
      findings: Array<{ claim: string; quote: string | null; url: string | null; date: string; publisher?: string }>;
      privateFindings: number;
      /** The agents (by name, sorted) whose applied changes rest on this exact entry, other than `checkedBy`, the one that saved it. `usedByError`: the box couldn't read who uses it. Absent on a box that predates it. */
      usedBy?: string[];
      usedByError?: boolean;
    }
  | { state: "missing" | "unavailable"; topic: string };

/** `file`: a file artifact (only on a `file` row). `path` is the box path the download route serves (`/api/download?path=`), from the box's own record; null when the record has none. */
export type ArtifactGet = {
  row: ArtifactRow;
  body?: string | null;
  context: ContextBlock<ArtifactContextText> | null;
  availability: ArtifactAvailability;
  file?: { sessionId: string | null; name: string | null; mime: string | null; path: string | null };
  page?: ArtifactPage;
  /** A report or page from a task that saved a research-library entry (the Read panel's block). Absent otherwise, and on a box that predates it. */
  research?: ArtifactResearch;
};

/** `artifacts:share-page`: a public copy of the page version, on the hosted pages, with the time it stops working. */
export type ArtifactPageShare = { ok: boolean; url: string; expiresAt: number | null };

/**
 * `artifacts:feedback-target`: where the person's note about a page goes. `task`: the task that made it (`running`: it is steered into the turn, else a new round starts); `project`: a routine's page, the
 * project's chat; `chat`: a conversation (`sessionId`). `agent` / `agentName` / `number` say who and which task, when known.
 */
export type ArtifactFeedbackTarget = { to: "task"; running: boolean; agent: string | null; agentName: string | null; number: number | null; project: string }
  | { to: "project"; agent: string | null; agentName: string | null; number: number | null; project: string }
  | { to: "chat"; sessionId: string; agent: string | null; agentName: string | null; number: number | null; project: string };

/** `artifacts:send-feedback` (a task's page): `delivery` is what the box did with the words. */
export type ArtifactFeedbackSent = { ok: boolean; delivery: "steer" | "continue" | "continue-pending"; agent: string | null; agentName: string | null; number: number | null };

/** `artifacts:seen` / `artifacts:dismiss`. */
export type ArtifactWrite = { ok: boolean; row: ArtifactRow };

export type ItemPill = "running" | "done" | "next" | "waiting" | "needs-you";

export type ItemHistoryRow = {
  at: number;
  kind: string;
  agent?: string;
  agentName?: string;
  model?: string | null;
  auto?: boolean;
  text?: string;
  status?: "done" | "failed" | "stopped";
  /** A failed `run-ended`: how long the run went, ms. Absent on an older box. */
  durationMs?: number;
};

/** `work:item` — the task side panel. */
export type WorkItem = {
  /** The project the task is in. Absent on an older box. */
  project?: string;
  item: { id: string; number: number; title: string; state: string; priority: string; held?: { reason: string; text?: string | null; since?: number } | null };
  header: { pill: ItemPill; startedFrom?: { requestId: string; sessionId: string; messageId: string } | null };
  now?: NowRow | null;
  /** A failed task being recovered. Absent otherwise, and on a box without recovery. */
  recovery?: Recovery;
  /** The newest run failed and its failure still stands: the box's raw reason and what can be done. Absent when nothing stands, and on an older box. */
  failure?: { actions: FailureAction[]; endReason?: string; durationMs?: number; at: number; /** The failed run's own model (which provider's login Reconnect opens). */ model?: string } | null;
  /** `endReason` / `durationMs`: a failure with no report of its own (its `text` is the same words, raw); `workWords.failureReason` words them. Absent on an older box. */
  result?: { status: "done" | "failed" | "stopped"; at: number; text?: string | null; endReason?: string; durationMs?: number } | null;
  history: ItemHistoryRow[];
  artifacts: ArtifactRow[];
  runs: Array<{ jobId: string; sessionId: string | null; status: string; live: boolean }>;
};

/** `needs:context {key}` (W5b; capability `needs-context-1`): the context of a decision. Never starts a model call; `pending` = not written yet. */
export type NeedsContext = ContextBlock<QuestionContextText>;

/** The bus hints the box publishes (backend spec §6). Each is a hint to refetch, never data to apply. */
export type WorkChangedHint = { projects: string[]; version: number };
export type ArtifactsChangedHint = { project: string };
export type NeedsContextHint = { key: string };
