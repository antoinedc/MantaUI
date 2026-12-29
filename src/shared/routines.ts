// Routines — THE wire contract (docs/superpowers/specs/2026-10-30-routines-design.md §3).
// The server returns exactly these shapes; the desktop renderer consumes them.

import type { Recovery } from "./workTypes";

export type RoutineIcon = "calendar-clock" | "chart" | "bug" | "alert" | "package" | "book" | "tag" | "shield";
export type RoutineAccess = "read" | "edit";
export type RoutineNotify = "findings" | "always" | "failures" | "never";
/** What a routine is for: a recurring report the user reads, or a check that informs a later decision (its runs reach Ready only on a threshold or a conclusion). */
export type RoutineKind = "digest" | "watch";
/** Why a watch run reaches the user: a limit it watches was crossed, or the watch reached its result. */
export type RunEscalation = "threshold" | "conclusion";
export type RoutineDestination =
  | { type: "new-session" }
  | { type: "session"; sessionID: string; followupId: string; enabledBeforeMove: boolean }; // moved into a chat (§8.2)

export interface Routine {
  /** A failed run of it being recovered (capability `failure-recovery-1`). */
  recovery?: Recovery;
  id: string; // 8 hex
  name: string; // 1..80 chars
  prompt: string; // instructions, 1..8000 chars
  icon: RoutineIcon; // default "calendar-clock"
  directory: string; // absolute (tilde expanded server-side), must exist
  projectName: string | null; // resolved server-side on read; null if none (UI falls back to basename(directory))
  cron: string; // 5-field, box-local time; validated with croner
  access: RoutineAccess; // default "read"
  model: { providerID: string; modelID: string; variant?: string } | null; // null = opencode default
  notify: RoutineNotify; // default "findings"
  rollUp: boolean; // default true: while the last report is unread, a run receives it and its report replaces it
  /** The server always sends it; optional here so existing fixtures stay valid. "digest" (default, and what every older routine reads as) or "watch". The team's own refresh / check-up routines keep their own marker here. */
  kind?: RoutineKind | "agent-refresh" | "fleet-checkup";
  enabled: boolean;
  destination: RoutineDestination; // default {type:"new-session"}
  catchUpHours: number; // default 6, 0..24
  createdAt: number;
  updatedAt: number; // epoch ms
  createdFrom: { sessionID: string } | null; // chat it was created in (for §8.2 default)
  nextRunAt: number | null; // null when disabled or destination is a session
  memoryUpdatedByRunId: string | null;
  agent: string | null; // Agents Phase 2: slug of the agent runs use; null = none (also old records)
}

export type RunStatus = "queued" | "running" | "needs_input" | "done" | "failed" | "timed_out" | "cancelled" | "skipped";
export type RunTrigger = "scheduled" | "catch_up" | "manual" | "ai";
export type RunOutcome = "findings" | "nothing";

export interface RoutineReport {
  outcome: RunOutcome;
  title: string; // ≤ 160 chars
  summary: string; // ≤ 400 chars
  body: string; // markdown, ≤ 8000 chars, may be ""
  /** The separate problems the run found (routines as jobs of the project chat, §6.4); the box sets each status by what the chat was already told. */
  items?: ReportItem[];
  /** A watch run's way to reach the user (see RoutineKind); absent on every other report. */
  escalate?: RunEscalation;
}

export type ReportItemStatus = "new" | "still-open" | "resolved";
export interface ReportItem {
  key: string; // ≤ 80, stable across runs
  title: string; // ≤ 160
  detail?: string; // ≤ 400
  status: ReportItemStatus;
}

/** What a run put in a chat, and what came of it (§6.3). Newest last. */
export interface SentEntry {
  via: "auto" | "composer";
  at: number;
  sessionId: string;
  chatName: string; // the project's name (or the folder's) the line reads "Sent to the <chatName> chat"
  messageId: string;
  delivery: "pending" | "delivered" | "abandoned";
  /** Tasks Manta started after it and before the person's next message. */
  next: Array<{ jobId: string; agent: string | null; title: string; status: string }>;
  replied: boolean; // an assistant message followed it
}

export interface RunRef {
  id: string;
  seq: number;
}

/**
 * A page a routine run delivered while it ran (HTML artifacts step 2): the report page draws it in its card. `url` is what the frame loads (null: this box has no address for pages); `createdAt` is when the run
 * made it, which the card's header says as "numbers as of <time>". Additive on `routines:run-get`.
 */
export interface RunPage {
  id: string;
  title: string;
  createdAt: number;
  url: string | null;
}

/** `routines:run-get`'s answer. `pages` is absent from a box before step 2; `pagesError` says the run's pages couldn't be read (the report is complete without them). */
export interface RoutineRunGet {
  run: RoutineRun;
  routine: Routine;
  prevRunId: string | null;
  nextRunId: string | null;
  pages?: RunPage[];
  pagesError?: string;
}

export interface RoutineRun {
  /** This failed run being recovered (capability `failure-recovery-1`). */
  recovery?: Recovery;
  id: string; // 10 hex
  routineName: string; // denormalised for lists
  projectName: string | null; // denormalised for lists (same rule as Routine.projectName)
  routineId: string;
  seq: number; // 1-based per routine
  trigger: RunTrigger;
  status: RunStatus;
  queuedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  sessionID: string | null; // pre-minted and persisted at dispatch, before the session exists
  worktree: { path: string; branch: string; baseSha: string } | null; // access:"edit" only
  report: RoutineReport | null;
  error: string | null; // human sentence, e.g. "PostHog returned 401"
  notes: string[]; // human sentences shown under the title
  readAt: number | null; // unread ⇔ null (see §6.4)
  notifiedAt: number | null;
  keptInSidebar: boolean; // true on a run an older release kept in the sidebar → never pruned (nothing sets it any more)
  memoryDiff: { added: string[] } | null; // lines present in the new memory but not the old one
  tokens: number | null; // input+output+cache over the session, when known
  question: string | null; // first pending question/permission text while needs_input
  reprompted: boolean; // the one missing-report re-prompt has been used
  reportCount: number; // routine_report calls accepted for this run (max 3)
  memoryAtStart: string; // the memory text injected into this run's prompt
  /** The unread runs handed to this run when it started (newest first); [] when none / rollUp off. */
  unreadAtStart: Array<RunRef & { title: string; coverage: "full" | "title"; rev: number }>;
  folds: RunRef[]; // runs this run's report replaced
  foldedInto: RunRef | null; // set on a replaced run: the run that replaced it
  reportRev: number; // bumped every time a report is stored on this run
  /** The background task the run is (`via: "job"`): the id of its row in the Sessions list. */
  jobId?: string | null;
  /** "job": the run is a background task of the project chat (its session is the task's). Absent: a headless run. */
  via?: "job" | null;
  /** The slug of the project the run started in (a run as a job of its chat; absent on a headless run and on a run an older box started). */
  projectSlug?: string | null;
  /** What the run put in a chat: its findings card and/or the person's composer sends. */
  sent?: SentEntry[];
  /** A findings run whose problems were all already sent: how many are still open (nothing went to the chat). */
  alreadyOpen?: number;
  /** The run's task waits for a free slot: it has no session to show yet. */
  waitingForSlot?: boolean;
  /** The model the run's task ran on, "provider/model", once the box knows it (a run as a job of the project chat). Absent: not known, the page says nothing. */
  model?: string | null;
  /** History only: true when the run's launch named no model (before every launch named one), so the page says "Sonnet 5.5 (auto)". */
  modelAuto?: boolean;
}

/** `routines:send-to-chat` input and answer (§6.2). */
export interface SendToChatInput {
  runId: string;
  text: string;
  files?: Array<{ remotePath: string; mime: string; filename: string }>;
}
export interface SendToChatResult {
  ok: true;
  sessionId: string;
  messageId: string;
  chatName: string;
}

export interface FollowupRow {
  // a schedule.mjs job projected for the Routines page
  id: string;
  prompt: string;
  label: string;
  cron: string;
  recurring: boolean;
  sessionID: string;
  sessionName: string | null;
  nextFireAt: number | null;
  routineId: string | null; // set when this follow-up is a moved routine (§8.2)
}

export interface RoutinesSummary {
  needsYou: number; // runs in needs_input
  unread: number; // unread runs (see §6.4)
  /** routineId → when its newest unread run ended (every routine with an unread run, unlike `findings`, which is cut at 20). Absent on a box that predates it. */
  unreadBy?: Record<string, number>;
  /**
   * Failed (or timed-out) runs of the last 24 h that nobody has picked up: no newer run of the routine, never put in a chat, and nothing in the work tracker
   * picked them up (its item closed, a newer run, held, a launch waiting). Absent on a box that predates it. `failedUnpickedBy` is per routine id (only the ones above 0).
   */
  failedUnpicked?: number;
  failedUnpickedBy?: Record<string, number>;
  concurrency: number; // configured slots
  routines: Routine[]; // all, sorted by name
  lastRuns: Record<string, RoutineRun | null>; // routineId → most recent run (any status)
  needs: RoutineRun[]; // needs_input runs, newest first
  findings: RoutineRun[]; // the unread runs (§6.4), newest first, max 20
  running: RoutineRun[]; // status running, oldest first
  waiting: RoutineRun[]; // status queued, FIFO order
  followups: FollowupRow[]; // every schedule.mjs job with kind "prompt", soonest first
  orphaned: Routine[]; // moved routines whose follow-up vanished (§8.2)
  tz: string; // box IANA time zone
  now: number; // server clock, for relative times
}

export interface RoutineDetail {
  routine: Routine;
  memory: string;
  runs: RoutineRun[]; // newest first, page of 30
  hasMore: boolean;
  stats: { runCount: number; firstRunAt: number | null; avgTokens: number | null };
}

export interface RoutineInput {
  name: string;
  prompt: string;
  icon?: RoutineIcon;
  directory: string;
  cron: string;
  access?: RoutineAccess;
  model?: Routine["model"];
  notify?: RoutineNotify;
  rollUp?: boolean; // default true
  kind?: RoutineKind; // default "digest"; update: omitted = unchanged
  catchUpHours?: number;
  memory?: string;
  createdFrom?: { sessionID: string } | null;
  enabled?: boolean; // default true
  agent?: string | null; // update: omitted = unchanged, null = clear
}

export type RoutineMoveTarget = { type: "origin" } | { type: "new" } | { type: "session"; sessionID: string };

/** Bus hint published after every routines store change (`{kind:"routines.updated"}`). */
export interface RoutinesUpdatedPayload {
  routineId?: string;
  runId?: string;
}
