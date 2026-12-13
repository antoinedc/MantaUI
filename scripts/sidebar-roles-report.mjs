#!/usr/bin/env node
// sidebar-roles-report.mjs — what the clean sidebar (consolidated work, phase 1) does to THIS box's rows. READ-ONLY.
//
//   node scripts/sidebar-roles-report.mjs [--state ~/.manta] [--db <opencode.db>] [--now <epoch ms>] [--json]
//
// Inputs, none of them written: `tmux list-windows -a`; COPIES of the delegate job store and the routines store (taken into a temp
// folder and removed again); the OpenCode database opened read-only (`resolveDbPath`, `PRAGMA query_only`, one primary-key read and
// one `LIMIT 1` per window); the agents' folders (a directory listing and the first lines of each agent.md, to tell the lead).
//
// A routine run in which the person typed a message of their own is a regular chat, not a routine run (the box's founder test over the recorded
// prompt origins, `routineRunPerson.mjs`): the origin store, the slash-command record and the schedule are read from COPIES, the messages from the database.
//
// Each window's role is decided by the SAME pure rules the box uses (`sessionRole`, src/shared/sessionRail.mjs) and the rows the
// sidebar draws by the same predicates the desktop uses (`isRootRole`, `isHiddenEmptyChat`). Printed per workspace: rows before (every
// window is a row today) → after (chat and terminal rows only, an old empty chat gone), what left and why, and the live work that
// shows under a chat as "Agent work · N".
//
// With `--topics <store>` (stage 3a) the same report is made AFTER the migration was applied: the chats the applied plan turned into the history of a
// project's topics (role `topicSource`, read from a scratch topic store that `topic-migration-report.mjs --apply --keep` left, opened read-only) are not
// roots any more, and each project's chat is named. Without it the report is the stage-1 one.
//
// The agents' hidden workspace ("manta-agents") is not a rail workspace: the rail never draws it. It is left out of the totals and printed
// on a line of its own: Manta's chats in its home folder (still listed under the Manta row of the Agents section) and the specialists'
// conversations (readable from their profiles only).
//
// Live work started by a hidden session (the tracker's own conversation) has no chat above it. The box hangs it under the project's led
// chat — the most recently active chat of that project, the one the tracker posts its questions into — wherever that chat's row is; the
// report does the same with the same facts (the job record's project, each chat's folder against the project registry's paths, each
// session's last update). With no such chat row, that work is ONE combined "Agent work" line, and the report lists it as such.
//
// What this cannot see (the box answers it live, this reads files): which subagents are RUNNING (a session's own turn is not in a file;
// only job records say a task is live), and handoff chains (a replaced session is counted as the window it is stamped on).

import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { TASKS } from "../src/server/dbTasks.mjs";
import { createRoutineRunPersonReader } from "../src/server/routineRunPerson.mjs";
import { createBackgroundClassifier, scheduledTexts } from "../src/server/topics/background.mjs";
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
 * record; `routineSessions` = session ids routine runs name; `personRuns` = the routine-run sessions that hold a message the person typed (a
 * regular chat, not a routine run); `isAgentHome(directory)`; `now`.
 */
export function buildReport({ windows: allWindows, sessions, jobs, routineSessions, personRuns = new Set(), isAgentHome, now, hiddenWorkspace = "manta-agents", projectOfDirectory = () => null, homeConversations = null, topicSources = null }) {
  const windows = allWindows.filter((w) => w.workspace !== hiddenWorkspace);
  const hiddenWindows = allWindows.filter((w) => w.workspace === hiddenWorkspace);
  const jobByChild = new Map();
  const jobChildren = new Set();
  for (const j of jobs) {
    if (!j?.childSessionID) continue;
    jobChildren.add(j.childSessionID);
    if (!j.supersededBy) jobByChild.set(j.childSessionID, j);
  }
  const bySid = new Map(allWindows.filter((w) => w.sessionId).map((w) => [w.sessionId, w]));
  const info = (sid) => sessions[sid] ?? null;
  const roleOf = (w) => {
    const s = w.sessionId ? info(w.sessionId) : null;
    return sessionRole({
      sessionId: w.sessionId,
      jobRecord: !!w.sessionId && jobChildren.has(w.sessionId),
      parentID: s?.parentID ?? null,
      routineRun: !!w.sessionId && (routineSessions.has(w.sessionId) || !!s?.routineId) && !personRuns.has(w.sessionId),
      agentHome: !!s?.directory && isAgentHome(s.directory),
      topicSource: !!w.sessionId && !!topicSources?.has(w.sessionId),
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

  const describe = (w) => ({ ...w, role: roleOf(w), live: liveOf(w), empty: !!w.sessionId && info(w.sessionId)?.empty === true, createdAt: w.sessionId ? info(w.sessionId)?.createdAt ?? null : null });
  const rows = windows.map(describe);
  const drawnRow = (w) => isRootRole(w.role) && !isHiddenEmptyChat({ role: w.role, empty: w.empty, createdAt: w.createdAt ?? undefined }, now, false);

  /** The chat the tracker posts a project's questions into: the most recently active drawn chat whose folder belongs to the project. */
  const ledChatOf = (slug) => {
    let best = null;
    for (const w of rows) {
      if (w.role !== "chat" || !w.sessionId || !drawnRow(w)) continue;
      const s = info(w.sessionId);
      if (!s || projectOfDirectory(s.directory) !== slug) continue;
      if (!best || (s.updatedAt ?? 0) > (info(best.sessionId)?.updatedAt ?? 0)) best = w;
    }
    return best;
  };
  /** Where a live piece of work sits: under the chat that started it, else (started by a hidden session) under its project's led chat, else nowhere. */
  const placeWork = (w) => {
    const host = hostOf(w);
    if (host && isRootRole(roleOf(host))) return host.workspace === hiddenWorkspace ? { hiddenChat: host } : { chat: host, how: "started it" };
    const j = jobByChild.get(w.sessionId);
    const slug = typeof j?.project === "string" ? j.project : j?.project?.slug;
    const parentHidden = !!j?.parentSessionID && info(j.parentSessionID)?.internal === true;
    if (slug && parentHidden) {
      const led = ledChatOf(slug);
      if (led) return { chat: led, how: "project's chat" };
    }
    return null;
  };

  const workspaces = new Map();
  const wsOf = (name) => {
    const ws = workspaces.get(name) ?? { workspace: name, before: 0, after: 0, left: {}, agentWork: new Map(), noChat: [] };
    workspaces.set(name, ws);
    return ws;
  };
  const addWork = (workspace, chatName, workName, how) => {
    const ws = wsOf(workspace);
    const list = ws.agentWork.get(chatName) ?? [];
    list.push(how === "project's chat" ? `${workName} (hung there by the box: its starter is a hidden session)` : workName);
    ws.agentWork.set(chatName, list);
  };
  const hidden = { workspace: hiddenWorkspace, windows: hiddenWindows.length, byRole: {}, placedUnderChats: [], underHomeChats: [], notDrawn: [] };
  for (const w of rows) {
    const ws = wsOf(w.workspace);
    ws.before++;
    if (drawnRow(w)) {
      ws.after++;
      continue;
    }
    const why = isRootRole(w.role) ? "empty chat" : w.role;
    ws.left[why] = (ws.left[why] ?? 0) + 1;
    if (!isRootRole(w.role) && w.live) {
      const placed = placeWork(w);
      if (placed?.chat) addWork(placed.chat.workspace, placed.chat.name, w.name, placed.how);
      else ws.noChat.push(w.name);
    }
  }
  for (const h of hiddenWindows.map(describe)) {
    hidden.byRole[h.role] = (hidden.byRole[h.role] ?? 0) + 1;
    if (!isRootRole(h.role) && h.live) {
      const placed = placeWork(h);
      if (placed?.hiddenChat) {
        hidden.underHomeChats.push(`${h.name} → "${placed.hiddenChat.name}"`);
      } else if (placed) {
        addWork(placed.chat.workspace, placed.chat.name, h.name, placed.how);
        hidden.placedUnderChats.push(`${h.name} → "${placed.chat.name}" in ${placed.chat.workspace}`);
      } else {
        hidden.notDrawn.push(h.name);
      }
    }
  }
  hidden.homeConversations = homeConversations;
  const list = [...workspaces.values()].sort((a, b) => b.before - a.before || (a.workspace < b.workspace ? -1 : 1));
  return {
    now,
    emptyGraceMs: EMPTY_CHAT_GRACE_MS,
    workspaces: list.map((ws) => ({ workspace: ws.workspace, before: ws.before, after: ws.after, left: ws.left, agentWork: Object.fromEntries(ws.agentWork), noChatToSitUnder: ws.noChat })),
    totals: { before: list.reduce((n, w) => n + w.before, 0), after: list.reduce((n, w) => n + w.after, 0), workspaces: list.length },
    hidden,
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
    if (ws.noChatToSitUnder.length) lines.push(`${" ".repeat(w)}                 live work with no chat of its project to hang under: ONE "Agent work · ${ws.noChatToSitUnder.length}" line: ${ws.noChatToSitUnder.join("; ")}`);
  }
  lines.push("", `total (rail workspaces only): ${report.totals.before} rows → ${report.totals.after} rows over ${report.totals.workspaces} workspaces`);
  if (report.topics) {
    lines.push(`with the migration applied: ${report.topics.leavingTheSidebar} conversation(s) became the history of a project's topics and are not rows; project chats: ${report.topics.projectChats.map((c) => `${c.project} → ${c.live}`).join(", ") || "none"}`);
  }
  const h = report.hidden;
  if (h) {
    const roles = Object.entries(h.byRole).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(", ");
    lines.push("", `${h.workspace} — the agents' workspace, never drawn in the rail, so not in the totals above: ${h.windows} windows (${roles || "none"}).`);
    const hc = h.homeConversations;
    if (hc) {
      const spec = Object.entries(hc.specialists).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
      lines.push(`  Manta's chats outside any project, still listed under the Manta row of the Agents section: ${hc.lead} (every top-level session in its home folder, windowed or not).`);
      lines.push(`  Specialists' conversations, readable from their profiles only (no list in the sidebar, none can be started): ${Object.values(hc.specialists).reduce((n, x) => n + x, 0)}${spec ? ` (${spec})` : ""}.`);
    }
    for (const x of h.underHomeChats) lines.push(`  live work started from a Manta chat outside any project (no row anywhere draws it; Fleet lists it): ${x}`);
    for (const x of h.placedUnderChats) lines.push(`  live work of this workspace shown under a project chat: ${x}`);
    if (h.notDrawn.length) lines.push(`  live work with no chat of its project to hang under (the rail hides this workspace, so it has no line): ${h.notDrawn.join("; ")}`);
  }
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

/** Run `fn` on a database opened read-only (a query-only handle), and close it. */
function withReadOnlyDb(dbPath, fn) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = 1");
    return fn(db);
  } finally {
    db.close();
  }
}

const readSessionFacts = (dbPath, ids) => withReadOnlyDb(dbPath, (db) => TASKS.topicSessionFacts(db, { ids }).sessions); // the one reader of a session's role facts, the box's own

/** A sqlite file and its WAL side files, copied into `tmp` (a copy never has the live file's open handles); returns the copy's path, or null when there is no such file. */
function copySqlite(path, tmp) {
  if (!existsSync(path)) return null;
  const copy = join(tmp, path.split("/").pop());
  for (const suffix of ["", "-wal", "-shm"]) if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix);
  return copy;
}

/**
 * The routine-run sessions (of `ids`) in which the person typed a message: the box's own founder test (`routineRunPerson.mjs` over
 * `createBackgroundClassifier`), fed from copies of the prompt-origin store, the slash-command record and the schedule, and the messages of the database.
 */
export async function readPersonRuns({ dbPath, ids, originsCopy, commands, scheduleJobs }) {
  if (ids.length === 0) return new Set();
  const origins = originsCopy ? new DatabaseSync(originsCopy) : null;
  try {
    const originStmt = origins?.prepare("SELECT origin, session_id AS sessionID FROM prompt_origin WHERE message_id = ?");
    const coverageStart = origins?.prepare("SELECT MIN(at) AS first FROM prompt_origin").get()?.first ?? null;
    const classify = createBackgroundClassifier({ originOf: (id) => originStmt?.get(id) ?? null, commandOf: (id) => commands?.[id] ?? null, coverageStart, scheduled: scheduledTexts(scheduleJobs ?? []) });
    const reader = createRoutineRunPersonReader({
      personTest: async () => classify,
      readMessages: async (list) => withReadOnlyDb(dbPath, (db) => TASKS.topicUnitMessages(db, { sessionIds: list, maxChars: 600, answerChars: 0, answersFor: 0, budgetMs: 20_000 })),
    });
    return await reader(ids);
  } finally {
    origins?.close();
  }
}

/** Top-level sessions in each agent's home folder, counted: the lead's (still listed in the sidebar) and each specialist's (profiles only). */
function countHomeConversations(dbPath, homes) {
  return withReadOnlyDb(dbPath, (db) => {
    const rows = db.prepare("SELECT directory, metadata, agent FROM session_v2 WHERE parent_id IS NULL AND directory LIKE ?").all("%/home");
    const out = { lead: 0, specialists: {} };
    for (const r of rows) {
      let internal = ["title", "compaction", "summary"].includes(r.agent);
      try {
        if ((r.metadata ? JSON.parse(r.metadata) : null)?.manta?.internal === true) internal = true;
      } catch {
        /* unreadable metadata: not marked */
      }
      if (internal) continue;
      for (const root of homes.roots) {
        const base = root.replace(/\/+$/, "");
        if (!r.directory.startsWith(`${base}/`)) continue;
        const parts = r.directory.slice(base.length + 1).split("/");
        if (parts.length !== 2 || parts[1] !== "home" || !parts[0]) continue;
        if (homes.leads.includes(parts[0])) out.lead++;
        else out.specialists[parts[0]] = (out.specialists[parts[0]] ?? 0) + 1;
      }
    }
    return out;
  });
}

/** The chats an applied plan turned into topic history, and the project chats, from a topic store (read-only; the same rule as the box: roles minus each project chat's own lineage). */
export function readTopicRoles(storePath) {
  return withReadOnlyDb(storePath, (db) => {
    const threads = db.prepare("SELECT key, project_slug, live_session_id FROM project_thread").all();
    const lineage = new Set(threads.flatMap((t) => [t.key, t.live_session_id]));
    const projects = new Set(threads.map((t) => t.project_slug));
    const hasRoles = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='topic_role'").get();
    const roles = hasRoles ? db.prepare("SELECT session_id, project_slug FROM topic_role").all() : [];
    return { topicSources: new Set(roles.filter((r) => projects.has(r.project_slug) && !lineage.has(r.session_id)).map((r) => r.session_id)), projectChats: threads.map((t) => ({ project: t.project_slug, key: t.key, live: t.live_session_id })) };
  });
}

/** The registered project (slug) a directory belongs to, by the longest registered path that contains it (the project registry, read-only). */
export function projectLookup(registry) {
  const entries = Object.values(registry?.projects ?? {}).flatMap((p) => (p.paths ?? []).map((path) => ({ slug: p.slug, path: String(path).replace(/\/+$/, "") })));
  entries.sort((a, b) => b.path.length - a.path.length);
  return (directory) => (typeof directory === "string" && directory ? entries.find((e) => directory === e.path || directory.startsWith(`${e.path}/`))?.slug ?? null : null);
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
    // sessions the report needs to know: every window's, and the starters of the jobs (is a starter a hidden session?)
    const ids = [...new Set([...windows.map((w) => w.sessionId), ...jobs.map((j) => j?.parentSessionID)].filter(Boolean))];
    const sessions = readSessionFacts(dbPath, ids);
    const registry = readJsonCopy(join(stateDir, "knowledge", "projects.json"), tmp);
    const topicStore = arg("--topics");
    const roles = topicStore ? readTopicRoles(topicStore) : null;
    // the routine runs among the windows, and which of them the person has written in
    const runIds = windows.map((w) => w.sessionId).filter((sid) => sid && (routineSessions.has(sid) || sessions[sid]?.routineId));
    const personRuns = await readPersonRuns({
      dbPath,
      ids: [...new Set(runIds)],
      originsCopy: copySqlite(join(stateDir, "knowledge", "state.sqlite"), tmp),
      commands: readJsonCopy(join(stateDir, "command-origins.json"), tmp),
      scheduleJobs: readJsonCopy(join(stateDir, "schedule.json"), tmp)?.jobs,
    });
    const report = buildReport({ windows, sessions, jobs, routineSessions, personRuns, isAgentHome: (d) => isAgentHomeDir(d, homes), now, projectOfDirectory: projectLookup(registry), homeConversations: countHomeConversations(dbPath, homes), topicSources: roles?.topicSources ?? null });
    if (roles) report.topics = { projectChats: roles.projectChats, leavingTheSidebar: roles.topicSources.size };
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
