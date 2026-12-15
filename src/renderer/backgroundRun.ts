// Pure logic for background slash commands (OpenCode V2 v2-next spec, Stage B).
// No React: everything here is unit-tested in backgroundRun.test.ts.
//
//   - which composer text is a valid slash command (the highlight), and when
//     that earns the "Run in background" box;
//   - the highlight overlay's segments (the alignment invariant);
//   - the running / uncertain / failed cards derived from the job store, and
//     the pairing of a running card with its finished (N4) result part;
//   - "Open session": the RPC + window selection, with both outcomes reported.
//
// The contract types below mirror the orchestrator-pinned seams (b-contracts
// P1, P3–P6); the RPC-facing ones come straight from the shared `Api`.

import type { Api } from "../shared/api";
import type { AutonomyAction, OpencodeMessage, OpencodePart } from "../shared/types";

// ===== Contract types (P1, P3–P6) =====

/** A command-list entry as the composer reads it (P1: `background` is set only when the box can PROVE it). */
export type SlashCommand = { name: string; background?: true };

/** P3: the N4 part. */
export type BackgroundResultPart = OpencodePart & {
  type: "background-result";
  childSessionId: string;
  jobId?: string;
  state: string;
  name?: string;
  agent?: string;
  /** The model the task ran on ("provider/model"), as the result recorded it. Absent on an older result: the job store then answers. */
  model?: string;
  text: string;
  /** The job ended while its model state was "blocked": shown as "Needs a decision" (spec 2026-11-14 A5). */
  endedBlocked?: boolean;
  /** Agents Phase 3: what the task did that the user asked to be told about, and what the autonomy settings blocked. */
  toldActions?: AutonomyAction[];
  blockedActions?: AutonomyAction[];
  /** Agents Phase 3c: Ask/Never actions the task reported doing, or whose command ran. */
  exceededActions?: AutonomyAction[];
  /** Agent chat tasks: the task was started from an agent's own conversation; where it ran and how (the result carries them itself). */
  startedFrom?: "agent-chat";
  project?: { slug: string; name: string };
  branch?: string;
  isolation?: "worktree" | "none";
};

const usableActions = (actions: readonly AutonomyAction[] | undefined): AutonomyAction[] =>
  (Array.isArray(actions) ? actions : []).filter((a) => a && typeof a.summary === "string" && a.summary);

const AGENT_REPORT = " (agent's report)";
const agentMark = (a: AutonomyAction): string => (a.source === "agent" ? AGENT_REPORT : "");

/** "Told you: fly deploy, serve_page" from the part's own list (never parsed from text); null when there is none. */
export function describeToldActions(actions: readonly AutonomyAction[] | undefined): string | null {
  const list = usableActions(actions);
  return list.length ? `Told you: ${list.map((a) => `${a.summary}${agentMark(a)}`).join(", ")}` : null;
}

/** "Blocked: fly deploy (needs your go-ahead), gh pr merge (not allowed)"; null when there is none. */
export function describeBlockedActions(actions: readonly AutonomyAction[] | undefined): string | null {
  const list = usableActions(actions);
  if (!list.length) return null;
  return `Blocked: ${list.map((a) => `${a.summary} (${a.level === "ask" ? "needs your go-ahead" : "not allowed"})${agentMark(a)}`).join(", ")}`;
}

/**
 * "Despite your settings: fly deploy (needs your go-ahead; agent says it did this), …"; null when there is none.
 * An agent-reported entry says so; any other came from a completed command, which is not proof the action happened.
 */
export function describeExceededActions(actions: readonly AutonomyAction[] | undefined): string | null {
  const list = usableActions(actions);
  if (!list.length) return null;
  const entry = (a: AutonomyAction): string => {
    const level = a.level === "ask" ? "needs your go-ahead" : "not allowed";
    const marker = a.source === "agent" ? "agent says it did this" : "matched in a completed command, outcome not checked";
    return `${a.summary} (${level}; ${marker})`;
  };
  return `Despite your settings: ${list.map(entry).join(", ")}`;
}

/** P4: the job-record fields the cards read (all optional — absent on old records). */
export type BackgroundJob = {
  id: string;
  name: string;
  /** The task's plain-language title (the box writes it; `name` is the slug it uses for the branch and window). Absent on an older box. */
  title?: string;
  parentSessionID: string;
  childSessionID: string | null;
  status: string; // "running" | "paused" | "done" | "failed" | "stopped"
  error: string | null;
  createdAt: number;
  origin?: string;
  attempt?: number;
  supersededBy?: string | null;
  completionOwner?: "manta" | "opencode";
  launchState?: "creating" | "submitting" | "running" | "uncertain";
  completionDelivery?: "pending" | "delivered" | "abandoned" | "deferred" | "not-needed" | "withheld" | null;
  /** Set when the job is a task for a named agent (Agents Phase 1): its display name and the user's request. */
  agentName?: string;
  request?: string;
  /** Agents Phase 2: "manta" when the lead handed the work off (the request is then the handoff title). */
  requestedBy?: "manta";
};

/** P5: the shared `Api`'s run-command input (it carries `background`) and result (`void | { jobId }`). */
export type RunCommandInput = Parameters<Api["opencodeRunCommand"]>[0];

/** P6 — the shared `Api`'s answer. */
export type OpenSessionResult = Awaited<ReturnType<Api["delegateOpenSession"]>>;

/** The slice of window.api this feature needs. */
export type BackgroundApi = Pick<Api, "opencodeCommands" | "opencodeRunCommand" | "delegateOpenSession">;

export function backgroundApi(): BackgroundApi {
  return window.api;
}

// ===== Highlight + box =====

export type SlashToken = {
  kind: "manta" | "opencode";
  name: string;
  /** Index just past `/name` in the composer text. */
  end: number;
  /** The command always runs in the background (P1): the box shows checked + disabled. */
  alwaysBackground: boolean;
};

/**
 * Is the composer text a valid slash command? Only `/<name>` at index 0
 * counts (a leading space, a mid-text slash, an unknown name do not), and the
 * name must be one of Manta's own commands, an opencode command or a skill.
 * Arguments never matter. Manta's built-ins win over a same-named opencode
 * command, exactly as submit() resolves them.
 */
export function parseSlashToken(
  text: string,
  commands: ReadonlyArray<SlashCommand> | null | undefined,
  mantaNames: ReadonlySet<string>,
): SlashToken | null {
  const m = /^\/(\S+)/.exec(text);
  if (!m) return null;
  const name = m[1];
  const end = m[0].length;
  if (mantaNames.has(name)) return { kind: "manta", name, end, alwaysBackground: false };
  const known = commands?.find((c) => c.name === name);
  if (!known) return null;
  return { kind: "opencode", name, end, alwaysBackground: known.background === true };
}

/** The "Run in background" box is for opencode commands/skills only — never Manta's own. */
export function backgroundBoxVisible(token: SlashToken | null): boolean {
  return token?.kind === "opencode";
}

export const BACKGROUND_LOCKED_TITLE = "This command always runs in the background";
export const BACKGROUND_HELPER_TEXT =
  "runs in its own session, without this chat's history; the result comes back here";

/** Does a send go down the background path? (Locked boxes count as checked.) */
export function backgroundRequested(token: SlashToken | null, checked: boolean): boolean {
  return backgroundBoxVisible(token) && (checked || token!.alwaysBackground);
}

export type OverlaySegment = { text: string; command: boolean };

/**
 * The highlight overlay mirrors the textarea character for character, so its
 * segments must concatenate to EXACTLY the composer text: any drift moves the
 * coloured token off the glyphs it covers. Only the `/name` token is marked.
 */
export function overlaySegments(text: string, token: SlashToken | null): OverlaySegment[] {
  if (!token) return [{ text, command: false }];
  const out: OverlaySegment[] = [{ text: text.slice(0, token.end), command: true }];
  if (token.end < text.length) out.push({ text: text.slice(token.end), command: false });
  return out;
}

/** Split a validated `/name args` text for the run-command call (args are everything after the first whitespace run). */
export function splitSlashText(text: string): { name: string; args: string } | null {
  const m = text.match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
  return m ? { name: m[1], args: m[2] ?? "" } : null;
}

// ===== Cards from the job store (N5) =====

// `createdAt` is the job's start time: it anchors the card in the transcript
// after the message that was current when the job started (anchorBackgroundCards).
type CardBase = {
  key: string;
  jobId: string;
  name: string;
  createdAt: number;
  /** A task for a named agent (Agents Phase 1): the label and the user's request, quoted on the card. */
  agentName?: string;
  request?: string;
  /** Agents Phase 2: the lead handed this work off — the request line reads "<Lead> asked: …". */
  requestedBy?: "manta";
};
export type BackgroundCard =
  | ({ kind: "starting" } & CardBase)
  | ({ kind: "running"; paused: boolean } & CardBase)
  | ({ kind: "uncertain" } & CardBase)
  | ({ kind: "failed"; error: string } & CardBase)
  | ({ kind: "settling" } & CardBase);

export function isBackgroundResultPart(p: OpencodePart): p is BackgroundResultPart {
  return p.type === "background-result";
}

/** A N4 result message (the background-result part's message, `info.background`). */
export function isBackgroundResultMessage(msg: OpencodeMessage): boolean {
  return (
    (msg.info as { background?: unknown }).background === true ||
    msg.parts.some((p) => p.type === "background-result")
  );
}

export type FinishedKeys = { jobIds: Set<string>; childIds: Set<string> };

/** The jobs a transcript already shows a finished card for — a running card pairs by `jobId`, falling back to `childSessionId`. */
export function collectFinishedKeys(messages: ReadonlyArray<OpencodeMessage> | null | undefined): FinishedKeys {
  const keys: FinishedKeys = { jobIds: new Set(), childIds: new Set() };
  for (const msg of messages ?? []) {
    for (const p of msg.parts) {
      if (!isBackgroundResultPart(p)) continue;
      if (typeof p.jobId === "string" && p.jobId) keys.jobIds.add(p.jobId);
      if (typeof p.childSessionId === "string" && p.childSessionId) keys.childIds.add(p.childSessionId);
    }
  }
  return keys;
}

const LIVE = new Set(["running", "paused"]);

/** One run = one record: an older run of a continued job is never shown. */
export function isSupersededJob(job: { supersededBy?: string | null } | null | undefined): boolean {
  return !!job?.supersededBy;
}

/** Could this job still need a card? Lets the caller skip scanning the transcript when nothing qualifies. */
export function isCardCandidate(job: BackgroundJob, sessionId: string): boolean {
  if (job.parentSessionID !== sessionId) return false;
  if (job.supersededBy) return false;
  if (LIVE.has(job.status)) return true;
  if (job.completionOwner === "manta" && job.completionDelivery === "pending") return true;
  return failedBeforeStart(job);
}

function failedBeforeStart(job: BackgroundJob): boolean {
  if (job.status !== "failed") return false;
  if (job.launchState === "creating" || job.launchState === "submitting") return true;
  return job.origin === "command" && !job.childSessionID;
}

/**
 * The cards under the transcript for `sessionId`, oldest first.
 *  - running / paused → a running card; `launchState:"uncertain"` → the
 *    "couldn't confirm" card (never a spinner);
 *  - a job that failed before its child ran → a failure card with the error;
 *  - a Manta-owned job that finished but whose result is still on its way to
 *    this session → a "finished, result coming" card, so the card does not
 *    vanish for the stretch between the job ending and its result landing;
 *  - any job with a finished (N4) part in the transcript is skipped: the
 *    result card REPLACES it, so a job is never shown twice.
 */
export function deriveBackgroundCards(
  jobs: ReadonlyArray<BackgroundJob>,
  sessionId: string,
  finished: FinishedKeys,
): BackgroundCard[] {
  const cards: BackgroundCard[] = [];
  const mine = jobs
    .filter((j) => j.parentSessionID === sessionId && !j.supersededBy)
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const job of mine) {
    if (finished.jobIds.has(job.id)) continue;
    if (job.childSessionID && finished.childIds.has(job.childSessionID)) continue;
    const base: CardBase = {
      key: job.id,
      jobId: job.id,
      name: job.title?.trim() || job.name,
      createdAt: job.createdAt,
      ...(job.agentName ? { agentName: job.agentName } : {}),
      ...(job.request ? { request: job.request } : {}),
      ...(job.requestedBy === "manta" ? { requestedBy: "manta" as const } : {}),
    };
    if (LIVE.has(job.status)) {
      cards.push(
        job.launchState === "uncertain"
          ? { kind: "uncertain", ...base }
          : { kind: "running", ...base, paused: job.status === "paused" },
      );
    } else if (failedBeforeStart(job)) {
      cards.push({ kind: "failed", ...base, error: job.error || "It failed before it started" });
    } else if (job.completionOwner === "manta" && job.completionDelivery === "pending") {
      cards.push({ kind: "settling", ...base });
    }
  }
  return cards;
}

/** An "@agent" request the user just sent, shown at once while the box starts the task (Agents Phase 1). */
export type PendingAgentTask = {
  key: string;
  agentName: string;
  request: string;
  createdAt: number;
  jobId?: string;
  /** The topic selected when the request was sent (null = none): its job stays in focus there before the box has linked it. */
  topicId?: string | null;
};

/**
 * The live cards plus a "starting" card for each pending "@agent" request whose
 * job the store doesn't list yet, so pressing Enter shows something at once and
 * the real card takes over in the same place without a gap.
 */
export function withPendingAgentCards(
  cards: BackgroundCard[],
  pending: ReadonlyArray<PendingAgentTask>,
  jobIds: ReadonlySet<string>,
): BackgroundCard[] {
  // The box lists the job a few seconds BEFORE its answer gives us the id, so a
  // card already carrying this request also takes over (each claims one).
  const unclaimed = cards.filter((c) => c.kind !== "starting" && c.request).map((c) => c.request);
  const waiting = pending.filter((p) => {
    if (p.jobId && jobIds.has(p.jobId)) return false;
    const i = unclaimed.indexOf(p.request);
    if (i === -1) return true;
    unclaimed.splice(i, 1);
    return false;
  });
  if (waiting.length === 0) return cards;
  return [
    ...cards,
    ...waiting.map((p) => ({
      kind: "starting" as const,
      key: p.key,
      jobId: "",
      name: "starting…",
      createdAt: p.createdAt,
      agentName: p.agentName,
      request: p.request,
    })),
  ];
}

/** Same cards, field for field — lets the caller keep a stable reference while a streaming transcript re-derives them. */
/**
 * Places each card in the transcript, like a tool call: after the last row
 * that existed when its job started, so it stays where it was added instead of
 * following the tail. A job older than every loaded row anchors on the first
 * row. Arrays are reused from `prev` when an anchor's cards are unchanged, so
 * streaming deltas don't re-render the memo'd card lists.
 */
export function anchorBackgroundCards(
  cards: ReadonlyArray<BackgroundCard>,
  rows: ReadonlyArray<OpencodeMessage>,
  prev?: ReadonlyMap<string, BackgroundCard[]>,
): Map<string, BackgroundCard[]> {
  const out = new Map<string, BackgroundCard[]>();
  if (cards.length === 0 || rows.length === 0) return out;
  for (const card of cards) {
    let anchor = rows[0].info.id;
    for (const r of rows) {
      const t = r.info.time?.created;
      if (t == null || t > card.createdAt) continue;
      anchor = r.info.id;
    }
    const list = out.get(anchor);
    if (list) list.push(card);
    else out.set(anchor, [card]);
  }
  if (prev) {
    for (const [id, list] of out) {
      const old = prev.get(id);
      if (old && sameBackgroundCards(old, list)) out.set(id, old);
    }
  }
  return out;
}

export function sameBackgroundCards(a: ReadonlyArray<BackgroundCard>, b: ReadonlyArray<BackgroundCard>): boolean {
  if (a.length !== b.length) return false;
  return a.every((c, i) => {
    const d = b[i] as Record<string, unknown>;
    const e = c as Record<string, unknown>;
    return Object.keys(e).length === Object.keys(d).length && Object.keys(e).every((k) => e[k] === d[k]);
  });
}

// ===== Finished card copy =====

export type ResultTone = "ok" | "danger" | "neutral" | "warn";

export const NEEDS_DECISION_LABEL = "Needs a decision";

/** `endedBlocked` keeps the execution state (`completed`) but is not green: it is waiting on the parent (A5). */
export function resultTone(state: string, endedBlocked?: boolean): ResultTone {
  if (endedBlocked) return "warn";
  if (state === "completed" || state === "done") return "ok";
  if (state === "failed") return "danger";
  return "neutral";
}

export function resultStateLabel(state: string, endedBlocked?: boolean): string {
  if (endedBlocked) return NEEDS_DECISION_LABEL;
  if (state === "completed") return "done";
  return state || "finished";
}

/** The card's name: the command ("/review HEAD~1") when known, else the agent, else a plain label. */
export function resultTitle(part: Pick<BackgroundResultPart, "name" | "agent">): string {
  return part.name || (part.agent ? `${part.agent} subagent` : "Background session");
}

/**
 * The finished card's title. A task for a package agent (`part.agent` is
 * `agent-<slug>`) is titled with the agent's display name, followed by the task
 * name; everything else keeps `resultTitle`.
 */
export function resultTitleFor(
  part: Pick<BackgroundResultPart, "name" | "agent">,
  agentDisplayName: string | null,
): string {
  if (!agentDisplayName) return resultTitle(part);
  return part.name ? `${agentDisplayName} · ${part.name}` : agentDisplayName;
}

// ===== Open session =====

/**
 * Open a background job's session. Both outcomes are visible: the caller gets
 * `{ok:false, error}` for a refusal, a throw or a malformed answer, and
 * `{ok:true}` only after the window has been selected.
 */
export async function openJobSession(
  jobId: string,
  deps: {
    open: (input: { jobId: string }) => Promise<unknown>;
    select: (tmuxSession: string, windowIndex: number) => Promise<void>;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  let r: unknown;
  try {
    r = await deps.open({ jobId });
  } catch (e) {
    return { ok: false, error: describeError(e, "Couldn't open the session") };
  }
  const res = r as Partial<OpenSessionResult> | null | undefined;
  if (res && res.ok === false) {
    return { ok: false, error: (res as { error?: string }).error || "Couldn't open the session" };
  }
  if (res && res.ok === true && typeof res.tmuxSession === "string" && Number.isInteger(res.windowIndex)) {
    try {
      await deps.select(res.tmuxSession, res.windowIndex as number);
    } catch (e) {
      return { ok: false, error: describeError(e, "Couldn't switch to the session") };
    }
    return { ok: true };
  }
  return { ok: false, error: "Couldn't open the session — the box gave an unexpected answer" };
}

function describeError(e: unknown, fallback: string): string {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return msg ? `${fallback}: ${msg}` : fallback;
}
