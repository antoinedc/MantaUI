#!/usr/bin/env node
// sidebar-roles-report.mjs — what the clean sidebar (consolidated work, phase 1) does to THIS box's rows. READ-ONLY.
//
//   node scripts/sidebar-roles-report.mjs [--state ~/.manta] [--db <opencode.db>] [--now <epoch ms>] [--json]
//
// Inputs, none of them written: `tmux list-windows -a`; COPIES of the delegate job store and the routines store (taken into a temp
// folder and removed again); the OpenCode database opened read-only (`resolveDbPath`, `PRAGMA query_only`, one primary-key read and
// one `LIMIT 1` per window); the agents' folders (a directory listing and the first lines of each agent.md, to tell the lead).
//
// Each window's role is decided by the SAME pure rules the box uses (`sessionRole`, src/shared/sessionRail.mjs) and the rows the
// sidebar draws by the same predicates the desktop uses (`isRootRole`, `isHiddenEmptyChat`). Printed per workspace: rows before (every
// window is a row today) → after (chat and terminal rows only, an old empty chat gone), what left and why, and the live work that
// shows under a chat as "Agent work · N".
//
// What this cannot see (the box answers it live, this reads files): which subagents are RUNNING (a session's own turn is not in a file;
// only job records say a task is live), and handoff chains (a replaced session is counted as the window it is stamped on). A live job whose
// chat is not a window of its workspace is listed as "no chat to sit under".

import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { EMPTY_CHAT_GRACE_MS, isAgentHomeDir, isHiddenEmptyChat, isRootRole, sessionRole } from "../src/shared/sessionRail.mjs";

const TERMINAL_JOB = new Set(["done", "failed", "stopped"]);
/** A job whose child still has a place in the sidebar: running or paused, or finished with its result not yet delivered (sessionStatus.mjs `isLiveJob`). */
export const isLiveJob = (j) => !TERMINAL_JOB.has(j?.status) || j?.completionDelivery === "pending" || j?.launchState === "uncertain";

/** `tmux list-windows -a` as rows. A window with no `@manta-session-id` is a terminal window. */
export function parseTmuxWindows(text) {
  return String(text)
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((line) => {
      const [workspace, index, name, path, sid] = line.split("\t");
      return { workspace, index: Number(index), name: name ?? "", path: path ?? "", sessionId: sid ? sid : null };
    });
}

/**
 * The pure core: windows + facts → the report. `facts.sessions[sid]` = { parentID, directory, createdAt, empty, routineId }; `jobs` = every delegate
 * record; `routineSessions` = session ids routine runs name; `isAgentHome(directory)`; `now`.
 */
export function buildReport({ windows, sessions, jobs, routineSessions, isAgentHome, now }) {
  const jobByChild = new Map();
  const jobChildren = new Set();
  for (const j of jobs) {
    if (!j?.childSessionID) continue;
    jobChildren.add(j.childSessionID);
    if (!j.supersededBy) jobByChild.set(j.childSessionID, j);
  }
  const bySid = new Map(windows.filter((w) => w.sessionId).map((w) => [w.sessionId, w]));
  const info = (sid) => sessions[sid] ?? null;
  const roleOf = (w) => {
    const s = w.sessionId ? info(w.sessionId) : null;
    return sessionRole({
      sessionId: w.sessionId,
      jobRecord: !!w.sessionId && jobChildren.has(w.sessionId),
      parentID: s?.parentID ?? null,
      routineRun: !!w.sessionId && (routineSessions.has(w.sessionId) || !!s?.routineId),
      agentHome: !!s?.directory && isAgentHome(s.directory),
    });
  };
  const liveOf = (w) => {
    const j = w.sessionId ? jobByChild.get(w.sessionId) : null;
    return !!j && isLiveJob(j);
  };
  /** The window of the nearest ancestor that is a window in this workspace (the job record's caller, else opencode's parent). */
  const hostOf = (w) => {
    const seen = new Set();
    let sid = w.sessionId;
    for (let depth = 0; sid && depth < 32 && !seen.has(sid); depth++) {
      seen.add(sid);
      const parent = jobByChild.get(sid)?.parentSessionID || info(sid)?.parentID || null;
      const host = parent ? bySid.get(parent) : null;
      if (host && host.workspace === w.workspace) return host;
      sid = parent;
    }
    return null;
  };

  const rows = windows.map((w) => ({ ...w, role: roleOf(w), live: liveOf(w), empty: !!w.sessionId && info(w.sessionId)?.empty === true, createdAt: w.sessionId ? info(w.sessionId)?.createdAt ?? null : null }));
  const workspaces = new Map();
  for (const w of rows) {
    const ws = workspaces.get(w.workspace) ?? { workspace: w.workspace, before: 0, after: 0, left: {}, agentWork: new Map(), noChat: [] };
    workspaces.set(w.workspace, ws);
    ws.before++;
    const drawn = isRootRole(w.role) && !isHiddenEmptyChat({ role: w.role, empty: w.empty, createdAt: w.createdAt ?? undefined }, now, false);
    if (drawn) {
      ws.after++;
      continue;
    }
    const why = isRootRole(w.role) ? "empty chat" : w.role;
    ws.left[why] = (ws.left[why] ?? 0) + 1;
    if (!isRootRole(w.role) && w.live) {
      const host = hostOf(w);
      if (host && isRootRole(roleOf(host))) {
        const list = ws.agentWork.get(host.name) ?? [];
        list.push(w.name);
        ws.agentWork.set(host.name, list);
      } else {
        ws.noChat.push(w.name);
      }
    }
  }
  const list = [...workspaces.values()].sort((a, b) => b.before - a.before || (a.workspace < b.workspace ? -1 : 1));
  return {
    now,
    emptyGraceMs: EMPTY_CHAT_GRACE_MS,
    workspaces: list.map((ws) => ({ workspace: ws.workspace, before: ws.before, after: ws.after, left: ws.left, agentWork: Object.fromEntries(ws.agentWork), noChatToSitUnder: ws.noChat })),
    totals: { before: list.reduce((n, w) => n + w.before, 0), after: list.reduce((n, w) => n + w.after, 0), workspaces: list.length },
  };
}

export function formatReport(report) {
  const lines = [];
  const date = new Date(report.now).toISOString();
  lines.push(`Sidebar rows before → after, per workspace (read-only report, ${date})`, "");
  const w = Math.max(9, ...report.workspaces.map((x) => x.workspace.length));
  lines.push(`${"workspace".padEnd(w)}  before  after  left the sidebar`, `${"-".repeat(w)}  ------  -----  ----------------`);
  for (const ws of report.workspaces) {
    const left = Object.entries(ws.left).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ");
    lines.push(`${ws.workspace.padEnd(w)}  ${String(ws.before).padStart(6)}  ${String(ws.after).padStart(5)}  ${left}`);
    for (const [chat, work] of Object.entries(ws.agentWork)) lines.push(`${" ".repeat(w)}                 Agent work · ${work.length} under "${chat}": ${work.join("; ")}`);
    if (ws.noChatToSitUnder.length) lines.push(`${" ".repeat(w)}                 live, no chat to sit under (${ws.noChatToSitUnder.length}): ${ws.noChatToSitUnder.join("; ")}`);
  }
  lines.push("", `total: ${report.totals.before} rows → ${report.totals.after} rows over ${report.totals.workspaces} workspaces`);
  return lines.join("\n");
}

// ---- reading the box (everything below only reads) ----

function readJsonCopy(path, tmp) {
  if (!existsSync(path)) return null;
  const copy = join(tmp, `${path.split("/").pop()}.copy`);
  copyFileSync(path, copy);
  return JSON.parse(readFileSync(copy, "utf8"));
}

/** Where agents' homes are (`<root>/<slug>/home`): the agents folder and every retired `agents-removed-*` one, and the lead's slug (a directory listing and the first lines of each agent.md). */
export function agentHomeRoots(stateDir) {
  const roots = [join(stateDir, "agents")];
  const leads = [];
  const agentsDir = roots[0];
  for (const e of existsSync(agentsDir) ? readdirSync(agentsDir, { withFileTypes: true }) : []) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const file = join(agentsDir, e.name, "agent.md");
    if (existsSync(file) && /^role:\s*lead\s*$/m.test(readFileSync(file, "utf8").slice(0, 600))) leads.push(e.name);
  }
  for (const r of existsSync(stateDir) ? readdirSync(stateDir, { withFileTypes: true }) : []) if (r.isDirectory() && r.name.startsWith("agents-removed-")) roots.push(join(stateDir, r.name));
  return { roots, leads };
}

function readSessionFacts(dbPath, ids) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = 1");
    const session = db.prepare("SELECT parent_id, directory, metadata, time_created FROM session_v2 WHERE id = ?");
    const anyMessage = db.prepare("SELECT 1 AS x FROM session_message WHERE session_id = ? LIMIT 1");
    const out = {};
    for (const id of ids) {
      const s = session.get(id);
      if (!s) continue;
      let routineId = null;
      try {
        const md = s.metadata ? JSON.parse(s.metadata) : null;
        routineId = typeof md?.manta?.routineId === "string" && md.manta.routineId ? md.manta.routineId : null;
      } catch {
        routineId = null;
      }
      out[id] = { parentID: s.parent_id || null, directory: s.directory || "", createdAt: s.time_created ?? null, empty: anyMessage.get(id) === undefined, routineId };
    }
    return out;
  } finally {
    db.close();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const stateDir = arg("--state") ?? join(homedir(), ".manta");
  const now = arg("--now") ? Number(arg("--now")) : Date.now();
  const { resolveDbPath } = await import("../src/server/opencodeDb.mjs");
  const dbPath = arg("--db") ?? resolveDbPath();
  if (!dbPath || !existsSync(dbPath) || statSync(dbPath).size === 0) throw new Error(`no readable OpenCode database at ${dbPath}`);
  const windows = parseTmuxWindows(execFileSync("tmux", ["list-windows", "-a", "-F", "#{session_name}\t#{window_index}\t#{window_name}\t#{pane_current_path}\t#{@manta-session-id}"], { encoding: "utf8" }));
  const tmp = mkdtempSync(join(process.env.MANTA_REPORT_TMP ?? tmpdir(), "sidebar-roles-"));
  try {
    const jobs = readJsonCopy(join(stateDir, "delegate-jobs.json"), tmp)?.jobs ?? [];
    const routines = readJsonCopy(join(stateDir, "routines.json"), tmp);
    const routineSessions = new Set((routines?.runs ?? []).map((r) => r.sessionID).filter(Boolean));
    const homes = agentHomeRoots(stateDir);
    const ids = [...new Set(windows.map((w) => w.sessionId).filter(Boolean))];
    const sessions = readSessionFacts(dbPath, ids);
    const report = buildReport({ windows, sessions, jobs, routineSessions, isAgentHome: (d) => isAgentHomeDir(d, homes), now });
    console.log(argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(`sidebar-roles-report: ${e?.message ?? e}`);
    process.exit(1);
  });
}
