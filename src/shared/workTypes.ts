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

export type NowRow = {
  itemId: string;
  number: number;
  title: string;
  runs: number;
  agent: string | null;
  agentName: string | null;
  model: string | null;
  startedAt: number;
  line: string | null;
  step: string | null;
  jobId: string | null;
  sessionId: string | null;
};

export type NextRow = {
  kind: "queued" | "open" | "scheduled" | "wait";
  itemId?: string;
  number?: number;
  title: string;
  agent?: string;
  model?: string | null;
  at?: number;
  waitKind?: "plan" | "budget" | "slots";
  provider?: string;
  count?: number;
};

export type EarlierCounts = { shipped: number; checks: number; decisions: number; failed: number; failedThenPassed: number };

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
  status?: "done" | "failed" | "stopped";
  artifactId?: string;
  requestId?: string;
  /** ≤ 140 characters: a report line, an answer label, the request title. */
  text?: string;
};

/** `work:activity` input: a keyset page of the merged feed, a window of at most 7 days. */
export type WorkActivityInput = { project: string; after?: number; before?: number; cursor?: string | null; limit?: number };
export type WorkActivity = { rows: ActivityRow[]; nextCursor: string | null };

export type ArtifactKind = "text" | "link" | "file" | "report";
export type ArtifactAction = "copy" | "open" | "download" | "read";

export type ArtifactRow = {
  id: string;
  project: string;
  projectName: string;
  itemId?: string;
  number?: number;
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

export type ArtifactsReady = { rows: ArtifactRow[]; counts: { byProject: Record<string, number>; total: number } };

export type ArtifactsAllInput = { projects?: string[]; kinds?: ArtifactKind[]; before?: string | null; limit?: number; includeOlder?: boolean };
export type ArtifactsAll = {
  rows: ArtifactRow[];
  nextCursor: string | null;
  counts: { byProject: Record<string, number>; byKind: Record<string, number> };
};

export type ArtifactAvailability = "available" | "expired" | "missing";

/** The "context" of an artifact (backend spec §2.8): what led to it, in the box's own words, or the agent's own words as a fallback. */
export type ContextBlock = {
  state: "written" | "fallback" | "pending";
  text: string;
  sources?: string[];
  writtenAt?: number | null;
  stale?: boolean;
} | null;

export type ArtifactGet = { row: ArtifactRow; body?: string | null; context: ContextBlock; availability: ArtifactAvailability };

/** `artifacts:seen` / `artifacts:dismiss`. */
export type ArtifactWrite = { ok: boolean; row: ArtifactRow };

export type ItemPill = "running" | "done" | "next" | "waiting" | "needs-you";

export type ItemHistoryRow = {
  at: number;
  kind: string;
  agent?: string;
  agentName?: string;
  model?: string | null;
  text?: string;
  status?: "done" | "failed" | "stopped";
};

/** `work:item` — the task side panel. */
export type WorkItem = {
  item: { id: string; number: number; title: string; state: string; priority: string; held?: { reason: string; text?: string | null; since?: number } | null };
  header: { pill: ItemPill; startedFrom?: { requestId: string; sessionId: string; messageId: string } | null };
  now?: NowRow | null;
  result?: { status: "done" | "failed" | "stopped"; at: number; text?: string | null } | null;
  history: ItemHistoryRow[];
  artifacts: ArtifactRow[];
  runs: Array<{ jobId: string; sessionId: string | null; status: string; live: boolean }>;
};

/** `needs:context` (W5b) — the context of a decision. `pending` means it is not written yet: show the fallback at once. */
export type NeedsContext = { state: "written" | "fallback" | "pending"; text: string; sources?: string[]; writtenAt?: number | null; stale?: boolean };

/** The bus hints the box publishes (backend spec §6). Each is a hint to refetch, never data to apply. */
export type WorkChangedHint = { projects: string[]; version: number };
export type ArtifactsChangedHint = { project: string };
export type NeedsContextHint = { key: string };
