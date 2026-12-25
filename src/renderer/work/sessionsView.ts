// The Sessions tab as rows (UI build plan row 12, P5; round 9 §3, mockup `#sessions`). Pure: no DOM, no reads. Two groups:
//   Conversations   the project's own conversation first, marked "Main", then the chats you started in its workspace
//   Agent sessions  running ones first (they breathe), then the finished ones, folded under "N finished since …"
// The windows are the store's (`projects[].windows`), the agent sessions the box's `agents:tasks` read cut down to this project. A session that has nothing to open (an agent row with no
// session to read) is a row that doesn't open: it is not a button.

import type { FleetEnded, FleetTask, FleetTasks, Project, SessionTreeNode, TmuxWindow } from "../../shared/types";
import { AGENTS_TMUX_SESSION } from "../agentDispatch";
import { rowKey } from "../agents/fleetView";
import { canOpenWindow, flattenDescendants, projectTreeRoots } from "../sessionTree";
import type { LogoState } from "./StatusLogo";
import { elapsedText, modelText, timeText } from "./projectView";
import { whenText } from "./readyView";
import { beingRecovered } from "./recoveryState";
import type { RunRecoveries, RunRecovery } from "../jobProgress";

// ---- the workspace's windows --------------------------------------------------------------------------------------------------------------------------

export type WindowRow = {
  windowIndex: number;
  /** The conversation's opencode session. */
  sessionId: string | null;
  /** The window's name. */
  name: string;
  /** Its folder. */
  path: string;
  /** When the conversation last had a message (the store's status stamp); null when it has none on record. */
  at: number | null;
};

/** What a window is: the box's own role when its tree names one, else what the window itself says (a chat holds a session, a job's window is a job's). false: not for this tab (a terminal, a job, a subagent, a routine run, an agent's own conversation). */
function isChatRow(w: TmuxWindow, nodes: ReadonlyArray<SessionTreeNode> | null): boolean {
  if (!canOpenWindow(w)) return false;
  const role = nodes?.find((n) => n.kind === "window" && n.windowIndex === w.index)?.role;
  return role ? role === "chat" : !w.job;
}

/** Is `path` the folder or inside it? */
const within = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder.replace(/\/+$/, "")}/`);

/**
 * The workspace's conversations (the project's own, `mainIndex`, first). A workspace the store doesn't have yet has none.
 * The `manta-agents` workspace is shared: it holds every project's conversation and every agent's own. Its windows are the project's only where their folder is the project's, which the project's
 * own conversation (Main) says; with no Main there is no folder to go by, and none is listed.
 */
export function windowRows(p: Project | null | undefined, mainIndex: number | null, lastAt: Readonly<Record<number, { lastMessageAt?: number } | undefined>> = {}): { main: WindowRow | null; chats: WindowRow[] } {
  const out: { main: WindowRow | null; chats: WindowRow[] } = { main: null, chats: [] };
  if (!p) return out;
  const nodes = projectTreeRoots(p)?.flatMap((r) => [r, ...flattenDescendants(r)]) ?? null;
  const shared = p.tmuxSession === AGENTS_TMUX_SESSION;
  const mainWindow = p.windows.find((w) => w.index === mainIndex);
  const folder = shared ? (mainWindow?.paneCurrentPath || null) : null;
  for (const w of p.windows) {
    if (shared && (folder == null || !within(w.paneCurrentPath || p.defaultCwd, folder))) continue;
    if (!isChatRow(w, nodes)) continue;
    const row: WindowRow = { windowIndex: w.index, sessionId: w.opencodeSessionId, name: w.name, path: w.paneCurrentPath || p.defaultCwd, at: lastAt[w.index]?.lastMessageAt ?? null };
    if (w.index === mainIndex) out.main = row;
    else out.chats.push(row);
  }
  return out;
}

const shortDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** When a conversation last had a message: "today at 10:13 AM" for today, else the day ("Dec 16"), in the system's locale. */
export const activeText = (at: number, now: number): string => (new Date(at).toDateString() === new Date(now).toDateString() ? whenText(at, now) : shortDay.format(at));

// ---- agent sessions -----------------------------------------------------------------------------------------------------------------------------------

export type AgentSessionRow = {
  key: string;
  logo: LogoState;
  /** The logo's name, where its state's own would be wrong ("Recovering"). */
  logoLabel?: string;
  /** The task's number, when the session is for one. */
  number: number | null;
  title: string;
  /** "dev with Sonnet 5.5 · running for 28 min". */
  sub: string;
  /** Epoch ms the session ended; null while it runs. */
  endedAt: number | null;
  /** The opencode session to read, or null: the row has nothing to open. */
  sessionId: string | null;
  running: boolean;
};

const END_WORDS: Record<FleetEnded["outcome"], { logo: LogoState; text: string }> = {
  done: { logo: "ok", text: "done" },
  "didnt-finish": { logo: "bad", text: "didn’t finish" },
  interrupted: { logo: "bad", text: "was interrupted" },
  stopped: { logo: "queued", text: "stopped" },
};

/** "dev with Sonnet 5.5"; Auto is not a model, so with none known it is just the agent. */
const who = (agent: string, model: string | null | undefined, catalogue: Map<string, string>): string => {
  const name = modelText(model, undefined, catalogue);
  return name ? `${agent} with ${name}` : agent;
};

/** One running (or paused) session of the box's read. `agentName` names the agent's slug. */
export function runningRow(t: FleetTask, now: number, catalogue: Map<string, string>, agentName: (slug: string) => string): AgentSessionRow {
  const paused = t.status === "paused-by-you";
  const for_ = t.startedAt != null ? ` for ${elapsedText(now - t.startedAt)}` : "";
  return {
    key: rowKey(t), logo: paused ? "wait" : "run", number: t.item?.number ?? null, title: t.item?.title ?? t.title,
    sub: `${who(agentName(t.agentSlug), t.model, catalogue)} · ${paused ? "paused" : `running${for_}`}`,
    endedAt: null, sessionId: t.sessionId ?? null, running: true,
  };
}

export function endedRow(t: FleetEnded, now: number, catalogue: Map<string, string>, agentName: (slug: string) => string, recovery?: RunRecovery): AgentSessionRow {
  const end = END_WORDS[t.outcome];
  const recovering = beingRecovered(recovery);
  return {
    key: rowKey(t), logo: recovering?.logo ?? end.logo, logoLabel: recovering?.label, number: t.item?.number ?? null, title: t.item?.title ?? t.title,
    sub: `${who(agentName(t.agentSlug), t.model, catalogue)} · ${recovering?.words ?? `${end.text} at ${timeText(t.endedAt, now)}`}`,
    endedAt: t.endedAt, sessionId: t.sessionId ?? null, running: false,
  };
}

/** The local midnight of `now`: the box lists what ended since its own midnight, so a boundary before this one reaches no further back than it. */
const midnight = (now: number): number => new Date(new Date(now).setHours(0, 0, 0, 0)).getTime();

/**
 * This project's agent sessions: the running ones in the box's order, then the finished ones newest first, folded. `since` is the boundary of the person's last look (the Overview's Earlier
 * keeps it for the visit): finished sessions are the ones after it, and the fold says "since 21:40". With none, or one from before today (the box's list begins at its midnight), the fold is
 * "today".
 */
export function agentSessions(
  tasks: FleetTasks | null | undefined,
  slug: string,
  now: number,
  catalogue: Map<string, string>,
  agentName: (slug: string) => string,
  since: number | null,
  recoveries: RunRecoveries = {},
): { running: AgentSessionRow[]; finished: AgentSessionRow[]; sinceLabel: string } {
  const bound = since != null && since >= midnight(now) ? since : null;
  const running = (tasks?.running ?? []).filter((t) => t.project === slug).map((t) => runningRow(t, now, catalogue, agentName));
  const finished = (tasks?.ended ?? [])
    .filter((t) => t.project === slug && (bound == null || t.endedAt >= bound))
    .sort((a, b) => b.endedAt - a.endedAt)
    .map((t) => endedRow(t, now, catalogue, agentName, recoveries[t.jobId]));
  return { running, finished, sinceLabel: bound != null ? `since ${timeText(bound, now)}` : "today" };
}

export const finishedLabel = (n: number, sinceLabel: string): string => `${n} finished ${sinceLabel}`;
