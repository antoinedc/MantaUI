// sessionStatus.mjs — per-window status and background-job nesting, decided on the box (WS11 D7 / audit S13, S14).
//
// What a session row shows (running dot, "N subagents", attention, nesting under its parent) used to be derived on
// each client from whatever it happened to hold (an open chat's transcript, a jobs poll, a children map). It is now
// one read: `windows[].job` on the session list, and one `windowStatus` stream frame per session.
//
// Sources are AUTHORITATIVE ONLY: each session's own execution state (the interpreter's `running` / `turnComplete`
// frames for ANY session id, and the connect-time running set), parent edges (`childSession` frames + delegate
// records + opencode's own session records) and delegate jobs. A relationship is NEVER inferred (from tool status or anywhere else),
// so a task tool that completed after launching background work leaves `subagents` / `busy` up while its child runs.
//
// `createSessionStatus` is dependency-injected (no I/O of its own); the pure derivations are exported for tests.
//
// Nesting (session-tree stage (a), docs/superpowers/specs/2026-11-05-session-tree.md): `windows[].job.parentWindowIndex`
// is a projection of the SESSION GRAPH, not a lookup of the record's parent among windows. Nodes are conversations (a
// handoff chain is one node); edges are (1) a Manta-owned job record's parent, (2) opencode's own `parentID`, (3) an
// explicit `session_link`. Nothing is inferred: a session with none of them is a root. A window's root is its nearest
// windowed ancestor's root, walking through windowless sessions, so a subagent's window coming and going never moves the rows below it.
//
// The session tree (stage (b), same spec §2/§3/§10): `Project.tree` is the rows the sidebar renders — every window
// exactly once, plus VIRTUAL rows for shown sessions that have no window (a running subagent, a job child, an idle
// ancestor that still holds shown descendants). Which sessions are shown, which project's tree they sit in and in
// which order is decided here and nowhere else; `windowStatus` frames cover every shown node with a session.
// Reads (a session's parent / title / directory, the inline-`task` classification) happen in background passes
// that call `recompute()`; `annotateProjects` itself stays synchronous.

import { completionOwnerOf, ownerByDirectory as delegateOwnerByDirectory } from "./delegate.mjs";
import { isMarkedInternal } from "./internalSessionMarker.mjs";
import { displayTitle } from "./jobTitle.mjs";
import { isAgentHomeDir, sessionRole } from "../shared/sessionRail.mjs";
import { isBackgroundSubagent } from "../shared/opencodeV2.mjs";
import { MANTA_WORKSPACE, decideWorkspaceConversation } from "./workspaceConversation.mjs";
import { stampThreadIds } from "./handoff/thread.mjs";

export { sessionRole };

/** A windowless session that just ended its turn stays a row this long (spec §2). */
export const LINGER_MS = 30_000;

// ----------------------------------------------------------------------------------------------------------------
// Pure: nesting (moved verbatim from the desktop's computeJobNesting)

/**
 * Background-job nesting for one project. A job's child window (the window whose opencodeSessionId ===
 * job.childSessionID) nests under its parent window (job.parentSessionID) whenever both
 * windows exist. Rows whose parent is itself nested are lifted to the nearest top-level ancestor (cycle-safe: a cycle
 * leaves its members top-level).
 * @returns {{ hidden: Set<number>, children: Map<number, number[]> }}
 */
export function computeJobNesting(project, jobs) {
  const hidden = new Set();
  const children = new Map();
  const byOpencodeId = new Map();
  for (const w of project.windows ?? []) {
    if (w.opencodeSessionId) byOpencodeId.set(w.opencodeSessionId, w);
  }
  const parentOf = new Map();
  for (const job of Object.values(jobs ?? {})) {
    if (!job.childSessionID || job.supersededBy) continue;
    const childWin = byOpencodeId.get(job.childSessionID);
    if (!childWin) continue;
    const nestUnder = job.parentSessionID;
    const parentWin = nestUnder ? byOpencodeId.get(nestUnder) : undefined;
    if (!parentWin || parentWin.index === childWin.index) continue;
    parentOf.set(childWin.index, parentWin.index);
  }
  for (const [child] of parentOf) {
    const seen = new Set([child]);
    let top = parentOf.get(child);
    while (parentOf.has(top) && !seen.has(top)) {
      seen.add(top);
      top = parentOf.get(top);
    }
    if (seen.has(top)) continue;
    hidden.add(child);
    const arr = children.get(top) ?? [];
    arr.push(child);
    children.set(top, arr);
  }
  for (const arr of children.values()) arr.sort((a, b) => a - b);
  return { hidden, children };
}

/**
 * The session list with each window's `job`: `{ id, status, parentWindowIndex }` for a window that IS a background
 * job's child (`parentWindowIndex` = the top-level window it nests under, or null when it stays top-level), else
 * null. `jobs` is the delegate records (array or object).
 */
export function annotateJobs(projects, jobs) {
  const list = (Array.isArray(jobs) ? jobs : Object.values(jobs ?? {})).filter((j) => j && j.childSessionID && !j.supersededBy);
  const byChild = new Map(list.map((j) => [j.childSessionID, j]));
  const record = Object.fromEntries(list.map((j) => [j.id, j]));
  return (projects ?? []).map((p) => {
    const nesting = computeJobNesting(p, record);
    const parentOfChild = new Map();
    for (const [parent, kids] of nesting.children) for (const k of kids) parentOfChild.set(k, parent);
    return {
      ...p,
      windows: (p.windows ?? []).map((w) => {
        const job = w.opencodeSessionId ? byChild.get(w.opencodeSessionId) : undefined;
        return {
          ...w,
          job: job ? { id: job.id, status: job.status, parentWindowIndex: parentOfChild.get(w.index) ?? null } : null,
        };
      }),
    };
  });
}

// ----------------------------------------------------------------------------------------------------------------
// Pure: busy beneath (moved verbatim from the desktop's sessionsWithActiveWork)

/**
 * Which sessions have work in flight ANYWHERE beneath them — their own turn, a subagent child (inline or
 * backgrounded, any depth), or a background job they started. Returns every running session plus all of its
 * ancestors. Cycle-safe.
 * @param {Iterable<string>} running  session ids currently running a turn (incl. windowless ones)
 * @param {Record<string,string>} parents  child session id → parent session id
 * @param {Record<string,object>|object[]} jobs  background-job records; a `running` job counts as work in its child
 *   session AND (when the edges do not already name one) its `parentSessionID`.
 */
export function sessionsWithActiveWork(running, parents, jobs) {
  const links = new Map(Object.entries(parents ?? {}));
  const seeds = [...running];
  for (const job of Array.isArray(jobs) ? jobs : Object.values(jobs ?? {})) {
    if (job.status !== "running" || job.supersededBy) continue;
    if (job.childSessionID) {
      seeds.push(job.childSessionID);
      if (job.parentSessionID && !links.has(job.childSessionID)) links.set(job.childSessionID, job.parentSessionID);
    } else if (job.parentSessionID) {
      seeds.push(job.parentSessionID);
    }
  }
  const out = new Set();
  for (const seed of seeds) {
    let cur = seed;
    while (cur && !out.has(cur)) {
      out.add(cur);
      cur = links.get(cur);
    }
  }
  return out;
}

/**
 * Descendants at ANY depth (by the parent edges, shown or collapsed) that are running or wait on a question /
 * permission, counted per ancestor: a job started by a collapsed subagent counts toward the root it is shown under.
 * A descendant counts once per ancestor; a cycle ends the walk.
 * @param {{ running: Set<string>, parentOf: Map<string,string>, jobs?: object[], own?: Map<string,{attention?: string|null}>, pendingAsk?: Iterable<string> }} m
 */
export function runningChildCounts(m) {
  return descendantSummary(m).counts;
}

/**
 * `runningChildCounts` plus, per ancestor, the strongest pending ask among its descendants at any depth
 * (question beats permission), excluding the ancestor's own ask. A pending-ask session whose kind is unknown (only the
 * injected live set names it) counts as a permission.
 * @param {Parameters<typeof runningChildCounts>[0]} m
 * @returns {{ counts: Map<string, number>, askBelow: Map<string, "question"|"permission"> }}
 */
export function descendantSummary(m) {
  const links = new Map(m.parentOf);
  for (const job of m.jobs ?? []) {
    if (!job.childSessionID || job.supersededBy || !job.parentSessionID || job.parentSessionID === job.childSessionID) continue;
    if (!links.has(job.childSessionID) || completionOwnerOf(job) === "manta") links.set(job.childSessionID, job.parentSessionID);
  }
  const askKind = new Map();
  for (const [sid, st] of m.own ?? []) if (st?.attention === "question" || st?.attention === "permission") askKind.set(sid, st.attention);
  for (const sid of m.pendingAsk ?? []) if (!askKind.has(sid)) askKind.set(sid, "permission");
  const active = new Set(m.running);
  for (const sid of askKind.keys()) active.add(sid);
  const counts = new Map();
  const askBelow = new Map();
  for (const a of active) {
    const seen = new Set([a]);
    const kind = askKind.get(a);
    let cur = links.get(a);
    while (cur && !seen.has(cur)) {
      counts.set(cur, (counts.get(cur) ?? 0) + 1);
      if (kind && askBelow.get(cur) !== "question") askBelow.set(cur, kind);
      seen.add(cur);
      cur = links.get(cur);
    }
  }
  return { counts, askBelow };
}

/**
 * One session's `windowStatus` payload from the maps. Pure.
 * @param {{ running: Set<string>, parentOf: Map<string,string>, jobs: object[], own: Map<string,{since?: number|null, attention?: string|null}>,
 *           stopped: Set<string>, pendingAsk?: Iterable<string>, activeWork?: Set<string>, childCounts?: Map<string, number>,
 *           askBelow?: Map<string, "question"|"permission"> }} m  `activeWork` / `childCounts` / `askBelow` may be passed to avoid recomputing them per session
 */
export function deriveWindowStatus(m, sessionId) {
  const activeWork = m.activeWork ?? sessionsWithActiveWork(m.running, Object.fromEntries(m.parentOf), m.jobs);
  const summary = m.childCounts && m.askBelow ? null : descendantSummary(m);
  const subagents = (m.childCounts ?? summary.counts).get(sessionId) ?? 0;
  const own = m.own.get(sessionId);
  return {
    running: m.running.has(sessionId),
    busy: activeWork.has(sessionId),
    startedAt: m.running.has(sessionId) ? (own?.since ?? null) : null,
    attention: own?.attention === "question" || own?.attention === "permission" ? own.attention : null,
    attentionBelow: (m.askBelow ?? summary.askBelow).get(sessionId) ?? null,
    subagents,
    stopped: m.stopped.has(sessionId),
  };
}

const nestingSignature = (projects) =>
  (projects ?? [])
    .map((p) => `${p.tmuxSession}:${(p.windows ?? []).filter((w) => w.job).map((w) => `${w.index}=${w.job.id}/${w.job.status}/${w.job.parentWindowIndex ?? "-"}`).join(",")}`)
    .join("|");

/** What a client renders: the old nesting AND the tree (structure, titles, job status). A change re-reads the list. */
// `live` on a chat or terminal row flips with every turn and is read by nobody (the client counts live work BENEATH a chat), so it
// is left out: a turn starting must not re-send the whole session list.
function treeReplacer(key, value) {
  return key === "live" && (this.role === "chat" || this.role === "terminal") ? undefined : value;
}
// The workspace's one conversation is part of what a client renders (its dot flips with every turn, by design: the row's dot is the box's).
const treeSignature = (projects) =>
  `${nestingSignature(projects)}§${JSON.stringify((projects ?? []).map((p) => p.tree ?? null), treeReplacer)}§${JSON.stringify((projects ?? []).map((p) => p.conversation ?? null))}`;

const jobsSignature = (list) =>
  (list ?? [])
    .map((j) => `${j.id}:${j.status}:${j.childSessionID ?? ""}:${j.parentSessionID ?? ""}:${j.supersededBy ?? ""}:${j.tmuxSession ?? ""}:${j.origin ?? ""}:${j.completionDelivery ?? ""}:${j.launchState ?? ""}`)
    .sort()
    .join("|");

/**
 * The tmux project that owns a directory (delegate.mjs's `ownerByDirectory`: an exact match on a project's cwd or a window's
 * path wins; otherwise the most specific project path that contains the directory; last, a window inside it. "/" owns nothing),
 * as its session name.
 */
export function ownerByDirectory(projects, directory) {
  return delegateOwnerByDirectory(projects, directory)?.tmuxSession ?? null;
}

/**
 * How a parent's assistant timeline records its `task` children: childId → "fg" (an inline foreground child: part of
 * the parent's turn, never a row) | "bg" (a background subagent). The FIRST block naming a child wins, exactly the
 * reconciler's rule (delegate.mjs `toolBlockFor` + the `background` test in `consider`).
 */
export function taskBlocksOf(assistantRecords) {
  const out = new Map();
  for (const rec of Array.isArray(assistantRecords) ? assistantRecords : []) {
    for (const block of Array.isArray(rec?.content) ? rec.content : []) {
      if (block?.type !== "tool") continue;
      const md = block.state?.metadata;
      const id = md?.sessionID ?? md?.sessionId;
      if (typeof id !== "string" || !id || out.has(id)) continue;
      out.set(id, isBackgroundSubagent(block.state?.input, md) ? "bg" : "fg");
    }
  }
  return out;
}

export const DEFAULT_STATUS = Object.freeze({ running: false, busy: false, startedAt: null, attention: null, attentionBelow: null, subagents: 0, stopped: false });
const MAX_EDGES = 5000;
const MAX_DEPTH = 32;
const RETRY_MS = [1000, 2000, 5000, 10000];
const UNKNOWN_READ_MIN_INTERVAL_MS = 5_000; // per session, between background parent reads
const MAX_TREE_STATE = 5000;
const MAX_GATES_PER_PASS = 40; // background reads per pass; the rest wait for the next recompute
const GATE_RETRY_MS = [1000, 2000, 5000, 10000];
const NO_BLOCK_READS = 3; // reads of the parent's timeline that must all miss before a child is judged "not an inline task child"
const TIMELINE_CACHE_MS = 1500;
const INFO_REFRESH_MIN_MS = 10_000;
const CYCLE = Symbol("cycle");

const isTerminalStatus = (j) => j?.status === "done" || j?.status === "failed" || j?.status === "stopped";
/** A job whose child still has a place in the tree: running/paused, or finished with its result not yet delivered. */
// (a queued task has no session yet: nothing of it belongs in the tree)
const isLiveJob = (j) => j?.status !== "queued" && (!isTerminalStatus(j) || j?.completionDelivery === "pending" || j?.launchState === "uncertain");

const ROLE_FACTS_TTL_MS = 60_000; // how long the routine-run / agent-home lists are trusted before a background re-read
const EMPTY_RECHECK_MS = 60_000; // an "empty" answer is re-read after this (a first message may have arrived); "not empty" is final
const EMPTY_FAIL_BACKOFF_MS = 30_000;
const PERSON_RECHECK_MS = 60_000; // "the person has typed nothing in this routine run" is re-read after this; "has typed" is final
const PERSON_FAIL_BACKOFF_MS = 30_000;
const PERSON_BATCH = 50;
const EMPTY_BATCH = 100;
const LED_CHAT_TTL_MS = 60_000; // a project's led chat is re-read at most this often
const FOLDER_FAIL_BACKOFF_MS = 30_000;
const FOLDER_PROJECT_TTL_MS = 60_000; // a workspace folder's registry project is looked up at most this often (a stale answer stands meanwhile)

const boundMap = (m, cap) => {
  while (m.size > cap) m.delete(m.keys().next().value);
};

/**
 * @param {object} d
 * @param {(evt: object) => void} d.publish  the bus's publish
 * @param {() => Iterable<string>} d.windowedSessionIds  opencode session ids that have a tmux window right now
 * @param {() => Promise<object[]>} d.loadJobs  the delegate records
 * @param {() => Promise<Iterable<string>>} [d.loadStopped]  conversation ids stopped by a usage limit
 * @param {() => Promise<string[]>} d.listActiveSessionIds  oc.listActiveSessionIds
 * @param {(id: string) => number|null|undefined} [d.runningSince]  the interpreter's start time of a running turn
 * @param {(id: string) => Promise<{status:"ok", parentID:string|null}|{status:"not-found"}|{status:"error"}>} d.getSessionParent
 * @param {(id: string) => Promise<{state:"found", session: object}|{state:"missing"}|{state:"unknown"}>} [d.readSession]
 *   one session record (parentID, title, directory, metadata). When given it REPLACES getSessionParent for every read, and
 *   the title / directory / internal marker are cached with the parent edge (the tree needs them for virtual rows)
 * @param {(id: string, opts: {type: string}) => Promise<object[]>} [d.listRawTimeline]  a session's raw timeline (the inline-`task`
 *   classification reads the PARENT's assistant records; absent → every parented windowless session is treated as inline)
 * @param {() => Set<string>} [d.handoffSuccessors]  the uncommitted handoff successors (never rows), read once per tree pass
 * @param {(sid: string) => ({parent: string|null}|undefined)} [d.linkOf]  rule 3: the explicit link entry of a session
 *   (`undefined` = none; `{parent: null}` = a suppression: no explicit edge — the child is a root)
 * @param {() => Iterable<string>} [d.linkEndpoints]  every session a link names (hydration candidates)
 * @param {() => Iterable<string>} [d.pendingAskSessionIds]  sessions with a pending question / permission right now
 * @param {() => unknown} [d.onJobsChanged]  a job record changed (the session list's `job` fields must be re-read)
 * @param {(fn: () => void) => void} [d.schedule]  coalescing tick (default: setTimeout 0)
 * @param {(fn: () => void, ms: number) => unknown} [d.setTimer]  hydration retry timer
 * @param {(sid: string) => string[]} [d.chainOf]  handoff replacement chain of a session (all members; default: just itself)
 * @param {(sid: string) => string|null} [d.successorOf]  the session that replaced `sid`, one step
 * @param {(sid: string) => Promise<boolean>} [d.isInternalSession]  a Manta-internal session is never a row
 * @param {(a: {project: string, windowIndex: number, sessionId: string}) => Promise<{closed: boolean}>} [d.closeViewWindow]
 *   closes one viewer window (`@manta-owner=view`) whose session has been finished for LINGER_MS; it re-checks the window and
 *   the session under the session's resource lock. Absent → viewer windows are never closed by the box.
 * @param {() => Promise<Iterable<string>>} [d.loadRoutineRunSessions]  the session ids routine runs name (a session's role)
 * @param {() => Promise<{topicSources: Set<string>, projectChats: Set<string>, threads?: Array<{project: string, liveSessionId: string, lineage: string[], waiting: boolean|null, inProgress: boolean|null}>}|null>} [d.loadTopicRoles]
 *   phase 3a: sessions that became the history of a project's topics (role `topicSource`, not a root) and the live sessions of the project chats
 *   (`projectChat: true`); `threads` = each project chat with every session of its lineage and what its topics are doing (the workspace's one conversation). `null` = not ready yet
 * @param {(sessionId: string) => boolean} [d.isSideChat]  a line's working conversation: never shown as a workspace's one conversation
 * @param {() => Promise<{roots: string[], leads: string[]}|null>} [d.loadAgentHomes]  the folders that hold agents' homes (`<root>/<slug>/home`:
 *   the agents folder and the retired ones) and the lead's slug(s): a session in a non-lead home is an agent conversation, never a chat row.
 *   `null` = not ready yet (asked again on the next pass)
 * @param {(projects: string[]) => Promise<Record<string, string>|null>} [d.loadLedChats]  for these registry projects (slugs), the chat Manta
 *   leads that the tracker posts its questions into (its most recently active one): `{ [slug]: sessionId }`, a project with none left out. Work
 *   started by a hidden session (the tracker's) hangs under that chat. Read in the background, never per pass; `null` = not ready yet
 * @param {() => Promise<{sessionId: string|null, lineage: string[]}|null>} [d.loadMantaConversation]  the lead's one conversation: its live session (follows its
 *   handoff chain) and every session of that chain; `sessionId: null` = it has none yet. Read in the background with the other role facts; `null` = not ready yet
 * @param {(folder: string) => Promise<string|null>} [d.projectOfFolder]  the registry project (slug) a workspace's folder belongs to, by a READ-ONLY lookup that
 *   never registers anything; `null` = none (a container folder included). Read in the background, once a minute per folder; a throw = not known yet
 * @param {(ids: string[]) => Promise<Record<string, {empty: boolean, createdAt: number|null}>>} [d.sessionEmptiness]  which of these
 *   sessions hold no message at all, read in the db worker (never on the main thread)
 * @param {(ids: string[]) => Promise<Iterable<string>|null>} [d.routineRunPerson]  which of these routine-run sessions hold a message the person
 *   typed (the box's founder test), read in the db worker. Such a run is a regular `chat`, not a `routineRun`. `null` = not ready yet
 * @param {() => number} [d.now]
 */
export function createSessionStatus(d) {
  const schedule = d.schedule ?? ((fn) => setTimeout(fn, 0));
  const setTimer = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms)?.unref?.());
  const running = new Set();
  const own = new Map(); // sid -> { since, attention }
  const parentOf = new Map(); // child -> parent (insertion order = LRU order for eviction)
  const rootIds = new Set(); // sessions an authoritative read said have NO parent
  const missing = new Set(); // sessions an authoritative read said no longer exist (known, not unknown)
  const now = d.now ?? (() => Date.now());
  const unknownReadAt = new Map(); // session id -> when a background parent read last started
  let placement = new Map(); // `${project}\0${sid}` -> last confidently projected parentWindowIndex
  // ---- the tree's own state (all keyed by session id or conversation key; bounded) ----
  const info = new Map(); // sid -> { title, directory, internal } from the one session read per candidate
  const special = new Map(); // sid -> boolean: a provenance-internal session (decided once)
  const inlineState = new Map(); // sid -> { state: "inline"|"no"|"unsure", reads }: is it an inline foreground `task` child?
  const gateAt = new Map(); // sid -> when its last background gate evaluation started
  const gateAttempts = new Map(); // sid -> consecutive evaluations that could not conclude
  const timelineCache = new Map(); // parent sid -> { at, blocks } (the parent's `task` blocks)
  const infoRefreshAt = new Map(); // sid -> when a refresh read last started
  const lingerUntil = new Map(); // sid -> epoch ms until which an ended session stays a row
  const lingerTimers = new Set(); // sids with a pending linger timer
  const seqOfKey = new Map(); // conversation / window key -> process-monotonic order
  const winSeq = new Map(); // `${project}\0${index}\0${sid}` -> order the window was first seen (root project choice)
  let seqCounter = 0;
  const rootProject = new Map(); // conversation key -> the project its root row was decided to sit in (retained)
  let treeParents = new Map(); // `${project}\0${key}` -> last confidently placed parent key (or null)
  let lastLayout = null; // the last tree layout (placementOf reads it)
  let gateRunning = false;
  let gateRetryPending = false;
  let lastProjects = null; // the last session list handed to annotateProjects (un-annotated)
  let hydratedOnce = false;
  let recomputePending = false;
  let resolveRunning = false;
  let background = Promise.resolve();
  let jobs = [];
  let stopped = new Set();
  // ---- the facts a session's role is decided from, besides the job records (loaded in the background) ----
  let routineSessions = new Set();
  let agentHomes = { roots: [], leads: [] };
  // consolidated work, phase 3a: chats the applied migration turned into the history of a project's topics, and the project chats' live sessions
  let topicRoles = { sources: new Set(), chats: new Set() };
  let roleFactsAt = -Infinity;
  let roleFactsLoading = false;
  // the workspace's one conversation (contract C1): facts read in the background, never per pass; `null` / `undefined` = not loaded yet
  let topicThreads = null; // every project chat: [{ project, key, liveSessionId, lineage, waiting, inProgress }]
  let mantaConversation; // the lead's one conversation: { sessionId, lineage }
  let homesLoaded = !d.loadAgentHomes;
  let routinesLoaded = !d.loadRoutineRunSessions;
  const folderProjects = new Map(); // workspace folder -> { slug: string|null, at }
  let folderLoading = false;
  let folderFailedAt = -Infinity;
  const updatedAt = new Map(); // sid -> when opencode says the session last changed (read with the session; never re-read for this)
  const ledChats = new Map(); // registry project slug -> the led chat's session id (the tracker's posting rule), or null for none
  const ledAt = new Map(); // slug -> when it was last read
  let ledLoading = false;
  const emptyInfo = new Map(); // sid -> { empty, createdAt, at }
  const personRuns = new Set(); // routine-run sessions in which the person has typed a message: final once true
  const personChecked = new Map(); // routine-run session -> when "no message of the person's" was last read (re-read after a minute)
  let needPerson = new Set(); // the routine-run sessions the last tree pass could not decide
  let personLoading = false;
  let personFailedAt = -Infinity;
  let emptyLoading = false;
  let emptyFailedAt = -Infinity;
  const lastEmitted = new Map(); // sid -> JSON of the last payload sent
  let tickScheduled = false;
  let attempt = 0;
  let retryPending = false;
  let hydrating = null;
  // Running edges seen on live frames WHILE a hydration read is in flight: the (older) read must not wipe them.
  let liveDuringHydration = null;
  let learning = null; // the sessions this hydration has (re)read so far
  let nestingSig = null;
  let nestingPending = false;
  let pendingJobs = Promise.resolve();

  const ownState = (sid) => {
    if (!own.has(sid)) own.set(sid, { since: null, attention: null });
    return own.get(sid);
  };

  function touchEdge(child, parent) {
    parentOf.delete(child); // re-insert → most recent
    parentOf.set(child, parent);
    rootIds.delete(child);
  }

  function evictIfNeeded() {
    if (parentOf.size <= MAX_EDGES) return;
    const keep = new Set(running);
    for (const sid of d.windowedSessionIds()) keep.add(sid);
    for (const seed of [...keep]) {
      let cur = parentOf.get(seed);
      let guard = 0;
      while (cur && !keep.has(cur) && guard++ < MAX_DEPTH) {
        keep.add(cur);
        cur = parentOf.get(cur);
      }
    }
    for (const child of [...parentOf.keys()]) {
      if (parentOf.size <= MAX_EDGES) break;
      if (!keep.has(child)) parentOf.delete(child);
    }
  }

  function dirty() {
    if (tickScheduled) return;
    tickScheduled = true;
    schedule(() => {
      tickScheduled = false;
      flush();
    });
  }

  /** A list holding just the windowed sessions, for a pass before the first session list has arrived. */
  function syntheticProjects() {
    const windows = [...d.windowedSessionIds()].map((sid, index) => ({ index, name: "", opencodeSessionId: sid, paneCurrentPath: "" }));
    return [{ tmuxSession: "", windows }];
  }

  /**
   * The payload of every shown node that has a session (window rows AND virtual rows, spec §3), keyed by the node's
   * canonical session AND by every window stamped with any member of its conversation. Computed over the graph:
   * `busy` = own turn, or anything running beneath it at any depth (shown or collapsed), or a running job below;
   * `subagents` = running descendants at any depth plus those waiting on a question / permission.
   */
  function allPayloads() {
    return computeAnnotated(lastProjects ?? syntheticProjects(), { conversations: false }).payloads();
  }

  /** The payloads of one computed pass (`computeAnnotated`'s graph and layout). */
  function payloadsOf(graph, layout) {
    const targets = new Map(layout.statusNodes);
    for (const sid of d.windowedSessionIds()) {
      const n = graph.canon(sid);
      const aliases = targets.get(n) ?? [n];
      if (!aliases.includes(sid)) aliases.push(sid);
      targets.set(n, aliases);
    }
    const runningNodes = new Set();
    for (const sid of running) runningNodes.add(graph.canon(sid));
    const askNodes = new Set();
    const ownNodes = new Map();
    for (const [sid, st] of own) {
      const n = graph.canon(sid);
      const e = ownNodes.get(n) ?? { since: null, attention: null };
      if (st.attention && !e.attention) e.attention = st.attention;
      if (running.has(sid) && st.since != null) e.since = st.since;
      ownNodes.set(n, e);
    }
    for (const sid of pendingAskIds()) askNodes.add(graph.canon(sid));
    const stoppedNodes = new Set();
    for (const sid of stopped) stoppedNodes.add(graph.canon(sid));
    // Running jobs, on nodes: a running job is work in its child AND (when the edges name no parent) its caller.
    const jobsCanon = [];
    const seeds = new Set([...runningNodes, ...askNodes]);
    for (const j of jobs) {
      if (j?.status !== "running" || j.supersededBy) continue;
      const child = j.childSessionID ? graph.canon(j.childSessionID) : undefined;
      const parent = j.parentSessionID ? graph.canon(j.parentSessionID) : undefined;
      jobsCanon.push({ status: "running", childSessionID: child, parentSessionID: parent });
      if (child) seeds.add(child);
      else if (parent) seeds.add(parent);
    }
    // The edges above every seed (rules 1–3 on conversation nodes); nothing else is needed to roll status up.
    const nodeParent = new Map();
    for (const seed of seeds) {
      let cur = seed;
      for (let depth = 0; depth < MAX_DEPTH && cur && !nodeParent.has(cur); depth++) {
        const p = graph.edgeParent(cur);
        if (!p) break;
        nodeParent.set(cur, p);
        cur = p;
      }
    }
    const m = { running: runningNodes, parentOf: nodeParent, jobs: [], own: ownNodes, stopped: stoppedNodes, pendingAsk: askNodes };
    m.activeWork = sessionsWithActiveWork(runningNodes, Object.fromEntries(nodeParent), jobsCanon);
    ({ counts: m.childCounts, askBelow: m.askBelow } = descendantSummary(m));
    const out = new Map();
    for (const [node, aliases] of targets) {
      const payload = deriveWindowStatus(m, node);
      for (const sid of new Set([node, ...aliases])) out.set(sid, payload);
    }
    return out;
  }

  /** Emit one `windowStatus` frame per windowed session whose payload CHANGED (ancestors included). */
  function flush() {
    const next = allPayloads();
    for (const [sid, payload] of next) {
      const json = JSON.stringify(payload);
      if (lastEmitted.get(sid) === json) continue;
      lastEmitted.set(sid, json);
      d.publish({ kind: "stream", sub: "windowStatus", sessionId: sid, payload });
    }
    for (const sid of [...lastEmitted.keys()]) if (!next.has(sid)) lastEmitted.delete(sid);
  }

  async function refreshJobs() {
    try {
      jobs = (await d.loadJobs()) ?? [];
    } catch {
      return false;
    }
    return true;
  }

  async function refreshStopped() {
    if (!d.loadStopped) return;
    try {
      stopped = new Set(await d.loadStopped());
    } catch {
      /* keep the last known set */
    }
  }

  // ---- the session graph --------------------------------------------------------------------------------------
  //
  // Built per pass from `projects` (which windows exist now) + the held edges. Nothing here does I/O.

  /** Which job records make a session an annotated row, and which are Manta-owned (rule-1 edges). */
  function recordIndex() {
    const annotated = new Set(); // child session ids of non-superseded records (today's set of `job` windows)
    const ruleOne = new Map(); // child -> parent for Manta-owned records (the caller)
    const liveChildren = new Set();
    const recordChildren = new Set(); // every non-superseded record's child: a delegate record proves a background (not inline) child
    const jobByChild = new Map(); // child -> the record shown on its row (last non-superseded one, as annotateJobs does)
    const allChildren = new Set(); // every record's child, superseded ones included (a session's role)
    for (const j of jobs) {
      if (j?.childSessionID) allChildren.add(j.childSessionID);
      if (!j?.childSessionID || j.supersededBy) continue;
      annotated.add(j.childSessionID);
      recordChildren.add(j.childSessionID);
      jobByChild.set(j.childSessionID, j);
      if (isLiveJob(j)) liveChildren.add(j.childSessionID);
      if (completionOwnerOf(j) !== "opencode" && j.parentSessionID && j.parentSessionID !== j.childSessionID) ruleOne.set(j.childSessionID, j.parentSessionID);
    }
    return { annotated, ruleOne, liveChildren, recordChildren, jobByChild, allChildren };
  }

  /** The explicit link entry of a session, defended against a throwing store. */
  function linkEntry(sid) {
    try {
      return d.linkOf?.(sid);
    } catch {
      return undefined;
    }
  }

  function buildGraph(projects) {
    const rec = recordIndex();
    const windowsBySid = new Map(); // sid -> [{ project, index, sid }]
    for (const p of projects ?? []) {
      for (const w of p.windows ?? []) {
        if (!w?.opencodeSessionId) continue;
        const list = windowsBySid.get(w.opencodeSessionId) ?? [];
        list.push({ project: p.tmuxSession, index: w.index, sid: w.opencodeSessionId });
        windowsBySid.set(w.opencodeSessionId, list);
      }
    }
    const byIndex = (a, b) => a.index - b.index || (a.project < b.project ? -1 : a.project > b.project ? 1 : 0);

    // Conversation nodes: a handoff chain is one node.
    const chains = new Map(); // sid -> { members, oldest, canon }
    const chainInfo = (sid) => {
      const hit = chains.get(sid);
      if (hit) return hit;
      let members;
      try {
        members = d.chainOf?.(sid);
      } catch {
        members = null;
      }
      if (!Array.isArray(members) || !members.includes(sid)) members = [sid];
      const hasPredecessor = new Set();
      for (const m of members) {
        const next = d.successorOf?.(m);
        if (typeof next === "string" && next !== m && members.includes(next)) hasPredecessor.add(next);
      }
      const oldest = members.find((m) => !hasPredecessor.has(m)) ?? [...members].sort()[0];
      const windowed = members.flatMap((m) => windowsBySid.get(m) ?? []).sort(byIndex);
      let canon;
      if (windowed.length > 0) {
        canon = windowed[0].sid;
      } else {
        canon = oldest;
        const seen = new Set([oldest]);
        for (;;) {
          const next = d.successorOf?.(canon);
          if (typeof next !== "string" || !next || seen.has(next)) break;
          seen.add(next);
          canon = next;
        }
      }
      const entry = { members, oldest, canon };
      for (const m of members) chains.set(m, entry);
      return entry;
    };
    const canon = (sid) => chainInfo(sid).canon;
    const keyOf = (sid) => chainInfo(sid).oldest;

    const windowsByNode = new Map(); // canonical node -> windows of any member
    for (const [sid, list] of windowsBySid) {
      const node = canon(sid);
      windowsByNode.set(node, [...(windowsByNode.get(node) ?? []), ...list]);
    }

    // A link written after a handoff replaces an older member's link/suppression too.
    const nodeLink = (node) => chainInfo(node).members.map(linkEntry).filter(Boolean).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
    /**
     * child node -> parent node: rule 1 (Manta-owned record), rule 2 (opencode's parentID), rule 3 (explicit link; a
     * suppression entry ends the walk here: it is not an edge).
     */
    function edgeParent(node) {
      const { members } = chainInfo(node);
      for (const m of members) {
        const p = rec.ruleOne.get(m);
        if (p && canon(p) !== node) return canon(p);
      }
      for (const m of members) {
        const p = parentOf.get(m);
        if (p && canon(p) !== node) return canon(p);
      }
      const linked = nodeLink(node)?.parent;
      if (typeof linked === "string" && linked && canon(linked) !== node) return canon(linked);
      return null;
    }
    const isKnownRoot = (node) => chainInfo(node).members.some((m) => rootIds.has(m) || missing.has(m));

    /** The ancestors above `start` (nodes), and how the walk ended: a known root, a cycle, or a node nobody has read. */
    function walkUp(start) {
      const path = [];
      const seen = new Set([start]);
      let cur = start;
      for (let depth = 0; depth < MAX_DEPTH; depth++) {
        const next = edgeParent(cur);
        if (next) {
          if (seen.has(next)) return { path, end: "cycle", at: cur };
          seen.add(next);
          path.push(next);
          cur = next;
          continue;
        }
        return { path, end: isKnownRoot(cur) ? "root" : "unknown", at: cur };
      }
      return { path, end: "root", at: cur };
    }

    /**
     * The window `w` (of `projectName`) nests under: the root of its nearest windowed ancestor, walking through
     * windowless sessions and lifting through ancestors that are themselves nested rows. `certain:false` when the
     * walk reached a session nobody has read yet (unknown is not root).
     */
    function projectWindow(projectName, w) {
      let certain = true;
      const unknown = [];
      const visited = new Set();
      const rootOf = (win) => {
        if (visited.has(win.index)) return CYCLE;
        visited.add(win.index);
        const walk = walkUp(canon(win.sid));
        for (const node of walk.path) {
          const wins = windowsByNode.get(node);
          if (!wins) continue;
          const here = wins.filter((x) => x.project === projectName && x.index !== win.index).sort(byIndex)[0];
          if (!here) return win.index; // windowed only in another project: this row is a top-level row here
          return rec.annotated.has(here.sid) ? rootOf(here) : here.index;
        }
        if (walk.end === "unknown") {
          certain = false;
          unknown.push(...chainInfo(walk.at).members);
        }
        return win.index;
      };
      const r = rootOf({ index: w.index, sid: w.opencodeSessionId });
      return { value: r === CYCLE || r === w.index ? null : r, certain, unknown };
    }

    return { rec, windowsBySid, windowsByNode, canon, keyOf, chainInfo, edgeParent, walkUp, projectWindow, byIndex };
  }

  // ---- the tree (spec §2, §3, §10) ----------------------------------------------------------------------------
  //
  // Pure over (projects, graph, held state). The only side effects are idempotent memo writes: a conversation's
  // order `seq`, a root row's retained project. Whatever a pass cannot decide without a read is returned in `need`.

  const winSeqOf = (project, w) => {
    const k = `${project}\0${w.index}\0${w.sid}`;
    let s = winSeq.get(k);
    if (s === undefined) {
      s = ++seqCounter;
      winSeq.set(k, s);
      boundMap(winSeq, MAX_TREE_STATE);
    }
    return s;
  };
  const seqOf = (key) => {
    let s = seqOfKey.get(key);
    if (s === undefined) {
      s = ++seqCounter;
      seqOfKey.set(key, s);
      boundMap(seqOfKey, MAX_TREE_STATE);
    }
    return s;
  };

  /** Sessions with a pending question / permission: the interpreter's latch plus the injected live set. */
  function pendingAskIds() {
    const out = new Set();
    for (const [sid, st] of own) if (st.attention === "question" || st.attention === "permission") out.add(sid);
    try {
      for (const sid of d.pendingAskSessionIds?.() ?? []) out.add(sid);
    } catch {
      /* the latch alone */
    }
    return out;
  }

  /**
   * Is a WINDOWLESS node eligible to be a row? "ok" | "excluded" | "unknown". Exclusions (spec §2): marked internal,
   * a provenance-internal session, an uncommitted handoff successor, an inline foreground `task` child. A
   * child of a live job record is exempt (the record is the row). `need` collects the sessions a background read would resolve.
   */
  function gateOf(node, graph, need, successors) {
    const { members } = graph.chainInfo(node);
    if (!successors || members.some((m) => successors.has(m))) return "excluded";
    const inf = info.get(node);
    // A record can place an unread job child, but cannot override a known exclusion.
    const liveJob = members.some((m) => graph.rec.liveChildren.has(m));
    if (!inf) {
      need.add(node);
      return liveJob ? "ok" : "unknown";
    }
    if (inf.internal) return "excluded";
    if (d.isInternalSession) {
      const s = special.get(node);
      if (s === undefined) {
        need.add(node);
        return "unknown";
      }
      if (s) return "excluded";
    }
    if (liveJob) return "ok";
    if (parentOf.get(node) && !members.some((m) => graph.rec.recordChildren.has(m))) {
      const st = inlineState.get(node)?.state;
      if (st === "inline") return "excluded";
      if (st !== "no") {
        need.add(node);
        return "unknown";
      }
    }
    return "ok";
  }

  /** The row for one window of the project, as the client sees it. */
  const windowRowKey = (project, index) => `window:${project}:${index}`;

  /**
   * Before the first hydration: exactly today's rows. Every window is a row; a job window nests under the window
   * `parentWindowIndex` names (the annotated list), siblings in window-index order.
   */
  function coldLayout(annotated, graph) {
    const trees = new Map();
    const statusNodes = new Map();
    const primary = new Map(); // canonical node -> "project\0index" of its primary window
    for (const [node, wins] of graph.windowsByNode) {
      const w = [...wins].sort(graph.byIndex)[0];
      primary.set(node, `${w.project}\0${w.index}`);
    }
    for (const p of annotated ?? []) {
      const rows = new Map();
      const order = [];
      for (const w of p.windows ?? []) {
        const sid = w.opencodeSessionId;
        let row;
        if (!sid) {
          row = { key: windowRowKey(p.tmuxSession, w.index), sessionId: null, kind: "window", windowIndex: w.index, title: w.name ?? "", job: null, outside: false, children: [] };
        } else {
          const n = graph.canon(sid);
          const aliases = statusNodes.get(n) ?? [];
          if (!aliases.includes(sid)) aliases.push(sid);
          statusNodes.set(n, aliases);
          if (primary.get(n) === `${p.tmuxSession}\0${w.index}`) {
            row = {
              key: graph.keyOf(n),
              sessionId: n,
              kind: "window",
              windowIndex: w.index,
              title: w.name ?? "",
              job: w.job ? { id: w.job.id, status: w.job.status, origin: graph.rec.jobByChild.get(sid)?.origin ?? "" } : null,
              outside: false,
              children: [],
            };
          } else {
            row = { key: windowRowKey(p.tmuxSession, w.index), sessionId: sid, kind: "window", windowIndex: w.index, title: w.name ?? "", job: null, outside: false, children: [] };
            row.extra = true;
          }
        }
        rows.set(w.index, row);
        order.push({ w, row });
      }
      const roots = [];
      for (const { w, row } of order) {
        const parent = w.job?.parentWindowIndex != null ? rows.get(w.job.parentWindowIndex) : null;
        if (parent && !parent.extra && parent !== row) parent.children.push(row);
        else roots.push(row);
      }
      const byWin = (a, b) => a.windowIndex - b.windowIndex;
      for (const { row } of order) row.children.sort(byWin);
      for (const { row } of order) delete row.extra;
      roots.sort(byWin);
      trees.set(p.tmuxSession, roots);
    }
    return { trees, statusNodes, placeIdx: new Map(), need: new Set(), parentKeys: new Map(), unknown: new Set() };
  }

  /** The hydrated tree: shown sessions, nesting, root placement, order. `annotated` is the list after `job` annotation. */
  /** The handoff successors for one tree pass; `null` when they can't be read, which excludes every windowless row. */
  function readSuccessors() {
    try {
      return d.handoffSuccessors?.() ?? new Set();
    } catch {
      return null;
    }
  }

  function layoutTree(projects, graph) {
    const successors = readSuccessors();
    const t = now();
    const need = new Set();
    const projectByName = new Map();
    for (const p of projects ?? []) projectByName.set(p.tmuxSession, p);

    // -- window-bearing nodes (a window is always a row), order seq assigned in (project, index) order
    const nodes = new Map(); // canonical sid -> node
    const terminal = [];
    for (const p of projects ?? []) {
      for (const w of p.windows ?? []) {
        const sid = w?.opencodeSessionId;
        if (!sid) {
          terminal.push({ project: p.tmuxSession, w });
          seqOf(windowRowKey(p.tmuxSession, w.index));
          continue;
        }
        const n = graph.canon(sid);
        let node = nodes.get(n);
        if (!node) {
          node = { sid: n, key: graph.keyOf(n), members: graph.chainInfo(n).members, windows: [], virtual: false };
          nodes.set(n, node);
          seqOf(node.key);
        }
        const win = { project: p.tmuxSession, index: w.index, name: w.name ?? "", path: w.paneCurrentPath ?? "", sid };
        winSeqOf(p.tmuxSession, win);
        node.windows.push(win);
      }
    }
    const gone = (n) => graph.chainInfo(n).members.some((m) => missing.has(m));
    const virtualNode = (n) => ({ sid: n, key: graph.keyOf(n), members: graph.chainInfo(n).members, windows: [], virtual: true });
    // A conversation's directory / title: the canonical member's read, else any member's.
    const infoOfNode = (N) => info.get(N.sid) ?? N.members.map((m) => info.get(m)).find(Boolean);
    const recordFor = (N) => {
      for (const m of N.members) {
        const j = graph.rec.jobByChild.get(m);
        if (j) return j;
      }
      return null;
    };

    // -- which windowless sessions are shown: running, pending ask, ended < LINGER_MS ago, or a live job's child
    const shown = new Map(nodes);
    const lingering = [];
    for (const [sid, until] of lingerUntil) if (until > t) lingering.push(sid);
    // a project chat (consolidated work, stage 3a) is always a row, window or not: it is where the project's topics live
    const candidates = [...running, ...pendingAskIds(), ...lingering, ...graph.rec.liveChildren, ...topicRoles.chats];
    for (const sid of candidates) {
      const n = graph.canon(sid);
      if (shown.has(n) || gone(n)) continue;
      if (gateOf(n, graph, need, successors) === "ok") shown.set(n, virtualNode(n));
    }
    // -- structural retention: an ancestor (by the edges) of a shown session stays while the descendant is shown
    for (const N of [...shown.values()]) {
      const walk = graph.walkUp(N.sid);
      if (walk.end === "cycle") continue;
      for (const a of walk.path) {
        if (shown.has(a) || gone(a)) continue;
        if (gateOf(a, graph, need, successors) === "ok") shown.set(a, virtualNode(a));
      }
    }

    // -- nesting + root placement; a windowless node that cannot be placed (or whose ancestry is unread) is not shown
    const dropped = new Set();
    const keyToSid = new Map();
    for (const [sid, N] of shown) keyToSid.set(N.key, sid);
    let parents = new Map();
    let placed = new Map();
    const unknown = new Set();
    const parentKeys = new Map();
    const needLed = new Set(); // registry projects with work a hidden session started: their led chat is read in the background
    const orphanNested = new Set(); // sessions nested under a led chat for that reason (they need no workspace of their own to nest)
    /** The registry project a job's record names (`{slug, name}` or the slug itself), or null. */
    const projectSlugOf = (N) => {
      const pr = recordFor(N)?.project;
      const slug = typeof pr === "string" ? pr : pr?.slug;
      return typeof slug === "string" && slug ? slug : null;
    };
    const authProjects = (N) => {
      const s = new Set();
      for (const w of N.windows) if (projectByName.has(w.project)) s.add(w.project);
      if (N.windows.length === 0) {
        const j = recordFor(N);
        if (j?.tmuxSession && projectByName.has(j.tmuxSession)) s.add(j.tmuxSession);
      }
      return s;
    };
    const chooseProject = (N) => {
      const byProject = new Map();
      for (const w of N.windows) {
        if (!projectByName.has(w.project)) continue;
        const s = winSeqOf(w.project, w);
        if (!byProject.has(w.project) || s < byProject.get(w.project)) byProject.set(w.project, s);
      }
      const cands = [...byProject].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(([p]) => p);
      const j = recordFor(N);
      if (j?.tmuxSession && projectByName.has(j.tmuxSession)) cands.push(j.tmuxSession);
      const dir = infoOfNode(N)?.directory;
      const owner = dir ? ownerByDirectory(projects, dir) : null;
      if (owner && projectByName.has(owner)) cands.push(owner);
      if (cands.length === 0) return null;
      const prev = rootProject.get(N.key);
      const pick = prev && cands.includes(prev) ? prev : cands[0];
      rootProject.set(N.key, pick);
      boundMap(rootProject, MAX_TREE_STATE);
      return pick;
    };

    for (let iter = 0; iter < 8; iter++) {
      parents = new Map();
      placed = new Map();
      unknown.clear();
      parentKeys.clear();
      const newDrops = new Set();
      for (const [sid, N] of shown) {
        if (dropped.has(sid)) continue;
        const walk = graph.walkUp(sid);
        let parent = null;
        if (walk.end !== "cycle") {
          for (const a of walk.path) {
            if (shown.has(a) && !dropped.has(a)) {
              parent = a;
              break;
            }
          }
        }
        // Work a hidden session started (the tracker's own conversation) has no chat of its own above it: it hangs under the chat Manta leads in
        // its project, the one the tracker posts into. With no such chat row it stays a root and the client folds it into one "Agent work" line.
        if (!parent && walk.end !== "cycle" && d.loadLedChats && walk.path.length > 0) {
          const slug = projectSlugOf(N);
          if (slug && gateOf(walk.path[0], graph, need, successors) === "excluded") {
            needLed.add(slug);
            const led = ledChats.get(slug);
            const ln = led ? graph.canon(led) : null;
            if (ln && ln !== sid && shown.has(ln) && !dropped.has(ln) && !graph.walkUp(ln).path.includes(sid)) {
              parent = ln;
              orphanNested.add(sid);
            }
          }
        }
        let certain = true;
        if (!parent && walk.end === "unknown") {
          certain = false;
          for (const m of graph.chainInfo(walk.at).members) unknown.add(m);
          // The last confidently placed nesting stands while the ancestry is unread.
          const last = treeParents.get(N.key);
          const lastSid = last ? keyToSid.get(last) : null;
          if (lastSid && lastSid !== sid && shown.has(lastSid) && !dropped.has(lastSid) && !graph.walkUp(lastSid).path.includes(sid)) parent = lastSid;
          else if (N.virtual && !N.members.some((m) => graph.rec.liveChildren.has(m))) {
            newDrops.add(sid); // unknown is not root: not shown until its ancestry has been read
            continue;
          }
        }
        if (certain) parentKeys.set(N.key, parent ? shown.get(parent).key : null);
        parents.set(sid, parent);
      }
      // A cycle through last-known parents (never through certain edges) breaks at the first repeat.
      for (const start of parents.keys()) {
        const seen = new Set([start]);
        let cur = parents.get(start);
        while (cur) {
          if (seen.has(cur)) {
            parents.set(start, null);
            break;
          }
          seen.add(cur);
          cur = parents.get(cur);
        }
      }
      const memo = new Map();
      const resolve = (sid) => {
        if (memo.has(sid)) return memo.get(sid);
        memo.set(sid, null);
        const N = shown.get(sid);
        const P = parents.get(sid);
        let res = null;
        if (P && !dropped.has(P) && shown.has(P)) {
          const r = resolve(P);
          if (r) {
            const a = authProjects(N);
            if (a.size === 0 || a.has(r.project) || orphanNested.has(sid)) res = { root: r.root, project: r.project, parent: P };
          }
        }
        if (!res) {
          const project = chooseProject(N);
          if (project) res = { root: sid, project, parent: null };
        }
        memo.set(sid, res);
        return res;
      };
      for (const sid of parents.keys()) {
        const res = resolve(sid);
        if (!res) newDrops.add(sid);
        else placed.set(sid, res);
      }
      if (newDrops.size === 0) break;
      for (const x of newDrops) dropped.add(x);
    }

    // -- build rows
    const seqOfNode = new Map();
    const built = new Map();
    const lowestWindow = (N, project) => N.windows.filter((w) => w.project === project).sort((a, b) => a.index - b.index)[0] ?? null;
    for (const [sid, res] of placed) {
      const N = shown.get(sid);
      const w = lowestWindow(N, res.project);
      const j = recordFor(N);
      const inf = infoOfNode(N);
      const node = {
        key: N.key,
        sessionId: sid,
        kind: w ? "window" : "virtual",
        windowIndex: w ? w.index : null,
        title: w ? w.name : (inf?.title?.trim() || (j && displayTitle(j)) || "Session"),
        job: j ? { id: j.id, status: j.status, origin: typeof j.origin === "string" ? j.origin : "" } : null,
        outside: !w && !res.parent,
        children: [],
      };
      built.set(sid, { node, w, N, res });
      seqOfNode.set(node, seqOf(N.key));
    }
    const bySeq = (a, b) => seqOfNode.get(a) - seqOfNode.get(b);
    for (const { node, res } of built.values()) if (res.parent) built.get(res.parent).node.children.push(node);
    for (const { node } of built.values()) node.children.sort(bySeq);

    const buckets = new Map(); // project -> [{ node, group, order }]
    const push = (project, node, group, order) => {
      const list = buckets.get(project) ?? [];
      list.push({ node, group, order });
      buckets.set(project, list);
    };
    const statusNodes = new Map();
    const placeIdx = new Map();
    for (const [sid, { node, w, N, res }] of built) {
      if (!res.parent) {
        if (node.kind === "window") push(res.project, node, 0, node.windowIndex);
        else push(res.project, node, 1, seqOfNode.get(node));
      }
      // Every other window of the node (duplicates, or windows in another project) is its own childless row.
      for (const x of N.windows) {
        if (w && x.project === w.project && x.index === w.index) continue;
        push(x.project, { key: windowRowKey(x.project, x.index), sessionId: x.sid, kind: "window", windowIndex: x.index, title: x.name, job: null, outside: false, children: [] }, 0, x.index);
      }
      const aliases = new Set([sid, ...N.windows.map((x) => x.sid)]);
      statusNodes.set(sid, [...aliases]);
      const rootEntry = built.get(res.root);
      const proj = projectByName.get(res.project);
      const directory = infoOfNode(N)?.directory ?? null;
      for (const m of N.members) placeIdx.set(m, { project: res.project, canonicalSessionId: sid, directory, rootPath: rootEntry?.w?.path || null, defaultCwd: proj?.defaultCwd ?? null });
    }
    for (const { project, w } of terminal) {
      push(project, { key: windowRowKey(project, w.index), sessionId: null, kind: "window", windowIndex: w.index, title: w.name ?? "", job: null, outside: false, children: [] }, 0, w.index);
    }
    const trees = new Map();
    for (const p of projects ?? []) {
      const list = buckets.get(p.tmuxSession) ?? [];
      list.sort((a, b) => a.group - b.group || a.order - b.order);
      trees.set(p.tmuxSession, list.map((x) => x.node));
    }
    return { trees, statusNodes, placeIdx, need, parentKeys, unknown, needLed };
  }

  // ---- session roles (consolidated work, phase 1) ----------------------------------------------------------------
  //
  // Every row the box sends carries `role` (what the session is, `sessionRole`), `live` (work is running / paused /
  // waiting on an answer / a job's result not yet delivered) and, for a chat root with no message at all, `empty` + `createdAt`.
  // The sidebar decides what to draw from these; nothing client-side guesses. Nothing here does I/O: the facts that are not
  // already held (routine runs, agent homes, which sessions are empty) are read in the background and the tree recomputed.

  /** Decorate every row of every tree, in place (the rows are built fresh on every pass). Returns the chat roots whose emptiness is unknown or stale. */
  function decorateTrees(trees, graph) {
    const t = now();
    const asks = pendingAskIds();
    const needEmpty = new Set();
    needPerson = new Set();
    const visit = (n, isRoot) => {
      const sid = n.sessionId;
      const members = sid ? graph.chainInfo(sid).members : [];
      let parentID = null;
      let routineRun = false;
      let personTyped = false;
      let directory = null;
      const routineMembers = [];
      for (const m of members) {
        parentID ??= parentOf.get(m) ?? null;
        const inf = info.get(m);
        if (routineSessions.has(m) || inf?.routineId) {
          routineRun = true;
          routineMembers.push(m);
          if (personRuns.has(m)) personTyped = true;
        }
        directory ??= inf?.directory ?? null;
      }
      // A routine run in which the person sent a message of their own is a conversation now: a regular chat. The routine's record and the
      // session's metadata are untouched (the Routines page still links the run to it); only the row's role changes.
      if (routineRun && personTyped) routineRun = false;
      else if (routineRun && d.routineRunPerson) {
        for (const m of routineMembers) {
          const c = personChecked.get(m);
          if (!c || t - c >= PERSON_RECHECK_MS) needPerson.add(m);
        }
      }
      n.role = sessionRole({
        sessionId: sid,
        jobRecord: members.some((m) => graph.rec.allChildren.has(m)),
        parentID,
        routineRun,
        agentHome: isAgentHomeDir(directory, agentHomes),
        topicSource: members.some((m) => topicRoles.sources.has(m)),
      });
      if (members.some((m) => topicRoles.chats.has(m))) n.projectChat = true;
      n.live =
        members.some((m) => running.has(m) || asks.has(m)) ||
        members.some((m) => {
          const j = graph.rec.jobByChild.get(m);
          return j ? isLiveJob(j) : false;
        });
      if (isRoot && n.role === "chat" && sid && d.sessionEmptiness) {
        const e = emptyInfo.get(sid);
        if (e) {
          if (e.createdAt != null) n.createdAt = e.createdAt;
          if (e.empty) n.empty = true;
        }
        if (!e || ((e.empty || e.absent) && t - e.at >= EMPTY_RECHECK_MS)) needEmpty.add(sid);
      }
      for (const c of n.children) visit(c, false);
    };
    for (const roots of trees.values()) for (const r of roots) visit(r, true);
    return needEmpty;
  }

  /** Re-read the routine-run sessions, agent homes, topic roles and Manta's conversation in the background when they are older than a minute. */
  function touchRoleFacts() {
    if (roleFactsLoading || (!d.loadRoutineRunSessions && !d.loadAgentHomes && !d.loadTopicRoles && !d.loadMantaConversation) || now() - roleFactsAt < ROLE_FACTS_TTL_MS) return;
    roleFactsLoading = true;
    roleFactsAt = now(); // a failed read is not retried in a loop: the last facts stand until the next minute
    void queueBackground(async () => {
      let changed = false;
      try {
        let topicsFailed = false;
        let mantaFailed = false;
        const [runs, homes, roles, manta] = await Promise.all([
          d.loadRoutineRunSessions ? d.loadRoutineRunSessions() : null,
          d.loadAgentHomes ? d.loadAgentHomes() : null,
          d.loadTopicRoles
            ? d.loadTopicRoles().catch((e) => {
                // without these a topic's old conversation just stays a row: more rows, never fewer
                topicsFailed = true;
                console.warn("[sessions] could not read which chats became topics' history:", e?.message ?? e);
                return null;
              })
            : null,
          d.loadMantaConversation
            ? d.loadMantaConversation().catch((e) => {
                // without it the agents' workspace is drawn as it always was
                mantaFailed = true;
                console.warn("[sessions] could not read Manta's conversation for its sidebar row:", e?.message ?? e);
                return null;
              })
            : null,
        ]);
        if (roles?.topicSources && roles?.projectChats) {
          const same = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
          if (!same(roles.topicSources, topicRoles.sources) || !same(roles.projectChats, topicRoles.chats)) changed = true;
          topicRoles = { sources: new Set(roles.topicSources), chats: new Set(roles.projectChats) };
          if (Array.isArray(roles.threads)) {
            if (JSON.stringify(roles.threads) !== JSON.stringify(topicThreads)) changed = true;
            topicThreads = roles.threads;
          }
        } else if (d.loadTopicRoles && !topicsFailed) {
          roleFactsAt = -Infinity; // the topics engine is not up yet: ask again on the next pass
        }
        if (manta && typeof manta === "object" && "sessionId" in manta) {
          if (JSON.stringify(manta) !== JSON.stringify(mantaConversation)) changed = true;
          mantaConversation = { sessionId: typeof manta.sessionId === "string" && manta.sessionId ? manta.sessionId : null, lineage: Array.isArray(manta.lineage) ? manta.lineage : [] };
        } else if (d.loadMantaConversation && !mantaFailed) {
          roleFactsAt = -Infinity; // the agents engine is not up yet: ask again on the next pass
        }
        if (runs) {
          const next = new Set(runs);
          if (next.size !== routineSessions.size || [...next].some((x) => !routineSessions.has(x))) changed = true;
          routineSessions = next;
          if (!routinesLoaded) changed = true;
          routinesLoaded = true;
        }
        if (homes && Array.isArray(homes.roots)) {
          if (JSON.stringify(homes) !== JSON.stringify(agentHomes)) changed = true;
          agentHomes = { roots: homes.roots, leads: Array.isArray(homes.leads) ? homes.leads : [] };
          if (!homesLoaded) changed = true;
          homesLoaded = true;
        } else if (d.loadAgentHomes) {
          roleFactsAt = -Infinity; // the agents engine is not up yet: ask again on the next pass
        }
      } catch (e) {
        // Without these facts a routine run or an agent conversation reads as a chat: more rows, never fewer.
        console.warn("[sessions] could not read the routine runs / agent homes for the session roles:", e?.message ?? e);
      } finally {
        roleFactsLoading = false;
      }
      if (changed) recompute();
    });
  }

  /**
   * The registry project of each workspace folder the conversation decision still needs (read-only lookups, in the background, at most once a minute per
   * folder). `undefined` from the reader = the registry is not open yet; a throw = it could not be asked. Either way nothing is cached, the workspace keeps
   * its old row, and the next try waits 30 s.
   */
  function loadFoldersFor(folders) {
    if (!d.projectOfFolder || folderLoading || !folders || folders.size === 0 || now() - folderFailedAt < FOLDER_FAIL_BACKOFF_MS) return;
    folderLoading = true;
    const batch = [...folders];
    void queueBackground(async () => {
      let changed = false;
      try {
        for (const folder of batch) {
          try {
            const found = await d.projectOfFolder(folder);
            if (found === undefined) {
              folderFailedAt = now();
              continue;
            }
            const slug = typeof found === "string" && found ? found : null;
            if (folderProjects.get(folder)?.slug !== slug) changed = true;
            folderProjects.delete(folder);
            folderProjects.set(folder, { slug, at: now() });
          } catch (e) {
            folderFailedAt = now();
            console.warn(`[sessions] could not look up the project of ${folder}:`, e?.message ?? e);
          }
        }
        boundMap(folderProjects, MAX_TREE_STATE);
      } finally {
        folderLoading = false;
      }
      if (changed) recompute();
    });
  }

  /** The led chat of each registry project that has work a hidden session started: read in the background, at most once a minute per project. */
  function loadLedChatsFor(slugs) {
    if (!d.loadLedChats || ledLoading || !slugs || slugs.size === 0) return;
    const t = now();
    const due = [...slugs].filter((slug) => t - (ledAt.get(slug) ?? -Infinity) >= LED_CHAT_TTL_MS);
    if (due.length === 0) return;
    ledLoading = true;
    for (const slug of due) ledAt.set(slug, t); // a failed read is not retried in a loop: the last answer stands until the next minute
    void queueBackground(async () => {
      let changed = false;
      try {
        const found = await d.loadLedChats(due);
        if (found && typeof found === "object") {
          for (const slug of due) {
            const sid = typeof found[slug] === "string" && found[slug] ? found[slug] : null;
            if ((ledChats.get(slug) ?? null) !== sid) changed = true;
            ledChats.set(slug, sid);
          }
          boundMap(ledChats, MAX_TREE_STATE);
          boundMap(ledAt, MAX_TREE_STATE);
        } else {
          for (const slug of due) ledAt.delete(slug); // the agents engine is not up yet: ask again on the next pass
        }
      } catch (e) {
        // Without it that work stays a root and the client folds it into one "Agent work" line: still shown, never lost.
        console.warn("[sessions] could not read the chats Manta leads for the work its tracker started:", e?.message ?? e);
      } finally {
        ledLoading = false;
      }
      if (changed) recompute();
    });
  }

  /** Which chat roots hold no message at all: one db-worker read per pass, throttled after a failure. */
  function loadEmptiness(ids) {
    if (!d.sessionEmptiness || emptyLoading || !ids || ids.size === 0 || now() - emptyFailedAt < EMPTY_FAIL_BACKOFF_MS) return;
    emptyLoading = true;
    const batch = [...ids].slice(0, EMPTY_BATCH);
    void queueBackground(async () => {
      let changed = false;
      try {
        const res = (await d.sessionEmptiness(batch)) ?? {};
        for (const sid of batch) {
          const v = res[sid];
          // A session the store does not know yet is not empty (it keeps its row) and is asked about again in a minute.
          const next = v ? { empty: v.empty === true, createdAt: Number.isFinite(v.createdAt) ? v.createdAt : null, at: now() } : { empty: false, createdAt: null, absent: true, at: now() };
          const was = emptyInfo.get(sid);
          if (!was || was.empty !== next.empty || was.createdAt !== next.createdAt) changed = true;
          emptyInfo.set(sid, next);
        }
        boundMap(emptyInfo, MAX_TREE_STATE);
      } catch (e) {
        // Unknown never reads as empty: the chat keeps its row.
        emptyFailedAt = now();
        console.warn("[sessions] could not read which conversations are empty:", e?.message ?? e);
      } finally {
        emptyLoading = false;
      }
      if (changed) recompute();
    });
  }

  /**
   * Which routine-run sessions hold a message the person typed (the box's own founder test, read in the db worker): one batched read per pass,
   * throttled after a failure. Unknown never reads as "typed": the run keeps its role. `null` = the reader is not up yet (asked again on the next pass).
   */
  function loadPersons() {
    if (!d.routineRunPerson || personLoading || needPerson.size === 0 || now() - personFailedAt < PERSON_FAIL_BACKOFF_MS) return;
    personLoading = true;
    const batch = [...needPerson].slice(0, PERSON_BATCH);
    void queueBackground(async () => {
      let changed = false;
      try {
        const typed = await d.routineRunPerson(batch);
        if (typed) {
          const found = new Set(typed);
          for (const sid of batch) {
            if (found.has(sid)) {
              if (!personRuns.has(sid)) changed = true;
              personRuns.add(sid);
              personChecked.delete(sid);
            } else {
              personChecked.set(sid, now());
            }
          }
          boundMap(personRuns, MAX_TREE_STATE);
          boundMap(personChecked, MAX_TREE_STATE);
        }
      } catch (e) {
        personFailedAt = now();
        console.warn("[sessions] could not read which routine runs the person has written in:", e?.message ?? e);
      } finally {
        personLoading = false;
      }
      if (changed) recompute();
    });
  }

  /**
   * The workspace folder the registry project of a workspace is looked up from: the directory the workspace started in (tmux's session path, which
   * a `cd` in a terminal window cannot change); when none is recorded, the first window's live folder. `null` = it has none.
   */
  const workspaceFolder = (p) => {
    for (const f of [p.startPath, p.defaultCwd]) if (typeof f === "string" && f && f !== "~") return f;
    return null;
  };

  /**
   * The workspace's one conversation (contract C1) for every workspace the facts allow, in place of nothing: a workspace whose facts are not loaded
   * yet gets no `conversation` (the client draws it as it always did). Pure over held state: it reads nothing; folders it still needs a registry
   * lookup for are returned in `folderNeed`.
   */
  function withConversations(list, layout, graph, payloads) {
    const folderNeed = new Set();
    const t = now();
    const dotOfPayload = (pl) => (pl.attention ?? pl.attentionBelow ?? null) != null ? "waiting" : pl.running || pl.busy ? "running" : "idle";
    const rowDot = (sid) => {
      const m = payloads();
      const pl = m.get(sid) ?? m.get(graph.canon(sid));
      if (pl) return dotOfPayload(pl);
      // a session with no row of its own in this pass (cold pass, no window): its own turn / ask
      const members = graph.chainInfo(sid).members;
      const asks = pendingAskIds();
      return members.some((x) => asks.has(x)) ? "waiting" : members.some((x) => running.has(x)) ? "running" : "idle";
    };
    const activityOf = (sid) => Math.max(0, ...graph.chainInfo(sid).members.map((x) => updatedAt.get(x) ?? 0));
    const out = list.map((p) => {
      const tree = layout.trees.get(p.tmuxSession) ?? [];
      const isManta = p.tmuxSession === MANTA_WORKSPACE;
      let folderProject;
      if (!isManta) {
        const folder = workspaceFolder(p);
        if (!d.projectOfFolder) folderProject = undefined;
        else if (!folder) folderProject = null;
        else {
          const e = folderProjects.get(folder);
          if (!e || t - e.at >= FOLDER_PROJECT_TTL_MS) folderNeed.add(folder);
          folderProject = e ? e.slug : undefined;
        }
      }
      const conversation = decideWorkspaceConversation({
        isManta,
        manta: mantaConversation,
        windows: (p.windows ?? []).map((w) => ({ index: w.index, sessionId: w.opencodeSessionId ?? null })),
        threads: topicThreads,
        folderProject,
        chatsReady: homesLoaded && routinesLoaded,
        chats: tree
          .filter((n) => n.role === "chat" && n.sessionId)
          .map((n) => ({ sessionId: n.sessionId, windowIndex: n.windowIndex, live: n.live === true, empty: n.empty === true, activity: activityOf(n.sessionId) })),
        rowDot,
        isSideChat: d.isSideChat,
      });
      return conversation ? { ...p, tree, conversation } : { ...p, tree };
    });
    return { out, folderNeed };
  }

  /** The session list with each job window's `parentWindowIndex` taken from the graph (today's output until hydrated), `tree`, and `conversation`. */
  function computeAnnotated(projects, { conversations = true } = {}) {
    const base = annotateJobs(projects, jobs);
    const graph = buildGraph(projects);
    let payloadMemo = null;
    // the status payloads of this pass, computed once and only when something asks (the dot of a conversation, or the status frames)
    const finish = (list, layout, rest) => {
      const payloads = () => (payloadMemo ??= payloadsOf(graph, layout));
      const { out, folderNeed } = conversations ? withConversations(list, layout, graph, payloads) : { out: list.map((p) => ({ ...p, tree: layout.trees.get(p.tmuxSession) ?? [] })), folderNeed: new Set() };
      return { out, ...rest, statusGraph: graph, layout, folderNeed, payloads };
    };
    if (!hydratedOnce) {
      const layout = coldLayout(base, graph);
      const emptyNeed = decorateTrees(layout.trees, graph);
      return finish(base, layout, { placement: placement, unknown: new Set(), graph: null, emptyNeed, ledNeed: null });
    }
    const nextPlacement = new Map();
    const unknown = new Set();
    const annotated = base.map((p) => ({
      ...p,
      windows: p.windows.map((w) => {
        const sid = w.opencodeSessionId;
        if (sid && !parentOf.has(sid) && !rootIds.has(sid) && !missing.has(sid)) unknown.add(sid);
        if (!w.job) return w;
        const r = graph.projectWindow(p.tmuxSession, w);
        const key = `${p.tmuxSession}\0${w.opencodeSessionId}`;
        let value;
        if (r.certain) {
          value = r.value;
        } else {
          for (const sid of r.unknown) unknown.add(sid);
          const last = placement.get(key);
          value = last !== undefined && (last === null || p.windows.some((x) => x.index === last)) ? last : w.job.parentWindowIndex;
        }
        nextPlacement.set(key, value);
        return value === w.job.parentWindowIndex ? w : { ...w, job: { ...w.job, parentWindowIndex: value } };
      }),
    }));
    const layout = layoutTree(projects, graph);
    for (const sid of layout.unknown) unknown.add(sid);
    const emptyNeed = decorateTrees(layout.trees, graph);
    return finish(annotated, layout, { placement: nextPlacement, unknown, graph, emptyNeed, ledNeed: layout.needLed });
  }

  /** Re-derive the projection and, only when it differs from the list last served, refresh the session list. */
  function recompute() {
    if (recomputePending) return;
    recomputePending = true;
    Promise.resolve()
      .then(() => {
        recomputePending = false;
        if (!lastProjects) return undefined;
        const res = computeAnnotated(lastProjects);
        if (res.graph) {
          triggerGates(res.layout.need);
          resolveUnknown(res.unknown);
          evaluateViewWindows(lastProjects, res.graph);
        }
        touchRoleFacts();
        loadFoldersFor(res.folderNeed);
        loadEmptiness(res.emptyNeed);
        loadPersons();
        loadLedChatsFor(res.ledNeed);
        return d.onJobsChanged && treeSignature(res.out) !== nestingSig ? d.onJobsChanged() : undefined;
      })
      .catch(() => {
        recomputePending = false;
      });
  }

  // ---- viewer windows (`@manta-owner=view`) -----------------------------------------------------------------------
  //
  // A window opened only to look at a session is left alone until its session has been seen WORKING (running / asking /
  // a live job at or beneath its node) while the window exists: that arms it, durably (a stamp on the window, so a
  // restart keeps it). An armed window is closed once its node has been finished for LINGER_MS — counted from the first
  // evaluation that saw it idle (a restart restarts the clock) or the end of the node's own linger, whichever is later.
  // A window opened on a session that is not running is never armed and is never closed by the box. Evaluated on every
  // tree pass; the injected closer re-checks everything under the exclusions.
  const viewIdleSince = new Map(); // `${project}\0${index}\0${sid}` -> when it was first seen idle (armed windows only)
  const viewArmedSeen = new Set(); // keys this process armed (the stamp is the durable record)
  const viewArming = new Set();
  const viewClosing = new Set();
  let viewTimerAt = null;

  function armViewWindow(v, key) {
    if (!d.armViewWindow || viewArming.has(key)) return;
    viewArming.add(key);
    Promise.resolve()
      .then(() => d.armViewWindow({ project: v.project, windowIndex: v.index, sessionId: v.sid }))
      .then((res) => {
        if (res?.armed !== false) viewArmedSeen.add(key); // a refusal (the window is no longer that viewer) arms nothing
      })
      .catch((e) => console.warn(`[sessions] could not arm the viewer window ${v.project}:${v.index}:`, e?.message ?? e))
      .finally(() => viewArming.delete(key));
  }

  function evaluateViewWindows(projects, graph) {
    if (!d.closeViewWindow || !hydratedOnce || !graph) return;
    const views = [];
    for (const p of projects ?? []) {
      for (const w of p.windows ?? []) {
        if (w?.owner === "view" && w.opencodeSessionId) views.push({ project: p.tmuxSession, index: w.index, sid: w.opencodeSessionId, armed: w.viewArmed === true });
      }
    }
    if (views.length === 0) {
      viewIdleSince.clear();
      viewArmedSeen.clear();
      return;
    }
    const t = now();
    // Every node with work at it or beneath it: the running / asking sessions and live job children, and their ancestors.
    const activeNodes = new Set();
    for (const seed of [...running, ...pendingAskIds(), ...graph.rec.liveChildren]) {
      const n = graph.canon(seed);
      activeNodes.add(n);
      for (const a of graph.walkUp(n).path) activeNodes.add(a);
    }
    const seen = new Set();
    let nextAt = null;
    for (const v of views) {
      const key = `${v.project}\0${v.index}\0${v.sid}`;
      seen.add(key);
      const armed = v.armed || viewArmedSeen.has(key);
      const node = graph.canon(v.sid);
      if (activeNodes.has(node)) {
        viewIdleSince.delete(key);
        if (!armed) armViewWindow(v, key);
        continue;
      }
      if (!armed) {
        viewIdleSince.delete(key); // opened on a session with no work: only observation arms it
        continue;
      }
      if (!viewIdleSince.has(key)) viewIdleSince.set(key, t);
      let dueAt = viewIdleSince.get(key) + LINGER_MS;
      for (const m of graph.chainInfo(node).members) dueAt = Math.max(dueAt, lingerUntil.get(m) ?? 0);
      if (dueAt > t) {
        nextAt = nextAt == null ? dueAt : Math.min(nextAt, dueAt);
        continue;
      }
      if (viewClosing.has(key)) continue;
      viewClosing.add(key);
      Promise.resolve()
        .then(() => d.closeViewWindow({ project: v.project, windowIndex: v.index, sessionId: v.sid }))
        .then((res) => {
          // Still stamped / running → try again after another linger, never in a tight loop.
          if (res?.closed !== true) viewIdleSince.set(key, now());
        })
        .catch((e) => console.warn(`[sessions] closing the viewer window ${v.project}:${v.index} failed:`, e?.message ?? e))
        .finally(() => viewClosing.delete(key));
    }
    for (const key of [...viewIdleSince.keys()]) if (!seen.has(key)) viewIdleSince.delete(key);
    for (const key of [...viewArmedSeen]) if (!seen.has(key)) viewArmedSeen.delete(key);
    if (nextAt != null && (viewTimerAt == null || viewTimerAt > nextAt)) {
      viewTimerAt = nextAt;
      setTimer(() => {
        if (viewTimerAt === nextAt) viewTimerAt = null;
        recompute();
      }, Math.max(0, nextAt - t) + 5);
    }
  }

  /** One linger timer per lingering session: when it fires and the linger is over, the tree is recomputed. */
  function startLinger(sid) {
    lingerUntil.set(sid, now() + LINGER_MS);
    boundMap(lingerUntil, MAX_TREE_STATE);
    if (lingerTimers.has(sid)) return;
    lingerTimers.add(sid);
    const arm = (ms) =>
      setTimer(() => {
        const left = (lingerUntil.get(sid) ?? 0) - now();
        if (left > 0) return arm(left + 5);
        lingerTimers.delete(sid);
        lingerUntil.delete(sid);
        recompute();
        return undefined;
      }, ms);
    arm(LINGER_MS + 5);
  }

  /** The one place a session's own turn flips; an ended turn lingers (spec §2). */
  function setRunning(sid, on) {
    const was = running.has(sid);
    if (on) running.add(sid);
    else running.delete(sid);
    if (on) {
      const e = emptyInfo.get(sid);
      if (e?.empty) emptyInfo.set(sid, { ...e, empty: false }); // a turn is running: a message exists now
    }
    if (was && !on) startLinger(sid);
  }

  /** Run `fn` after whatever background work is queued; failures never escape. */
  function queueBackground(fn) {
    background = background.then(fn).catch(() => {});
    return background;
  }

  /** Read the ancestry of sessions the projection could not place because nobody had read them. */
  function resolveUnknown(unknown) {
    if (resolveRunning || hydrating || !hydratedOnce) return;
    const t = now();
    const want = [];
    for (const sid of unknown) {
      const last = unknownReadAt.get(sid);
      if (last != null && t - last < UNKNOWN_READ_MIN_INTERVAL_MS) continue;
      unknownReadAt.set(sid, t);
      want.push(sid);
    }
    boundMap(unknownReadAt, 1000);
    if (want.length === 0) return;
    resolveRunning = true;
    void queueBackground(async () => {
      try {
        const visited = new Set();
        for (const sid of want) await resolveChain(sid, visited);
        evictIfNeeded();
      } finally {
        resolveRunning = false;
      }
      recompute();
    });
  }

  function observe(evt) {
    if (!evt || typeof evt !== "object") return;
    if (evt.kind === "stream") {
      const sid = evt.sessionId;
      const p = evt.payload;
      if ((evt.sub === "running" || evt.sub === "turnComplete") && sid) {
        const on = p?.running === true;
        setRunning(sid, on);
        ownState(sid).since = on ? (p?.since ?? null) : null;
        liveDuringHydration?.set(sid, { running: on, since: ownState(sid).since });
        dirty();
        recompute();
      } else if (evt.sub === "attention" && sid) {
        ownState(sid).attention = p?.kind ?? null;
        dirty();
        recompute();
      } else if (evt.sub === "childSession" && typeof p?.childSessionId === "string" && typeof p?.parentSessionId === "string") {
        const added = p.childSessionId !== p.parentSessionId && parentOf.get(p.childSessionId) !== p.parentSessionId;
        if (p.childSessionId !== p.parentSessionId) touchEdge(p.childSessionId, p.parentSessionId);
        evictIfNeeded();
        dirty();
        if (added) recompute();
      }
      return;
    }
    if (evt.kind === "handoff") {
      // A commit moves records and windows between members of one conversation: the node is the same, so nothing
      // should move — but verify, cheaply, rather than assume.
      if (evt.payload?.state === "committed") {
        dirty();
        recompute();
      }
      return;
    }
    if (evt.kind === "runningSet" && Array.isArray(evt.payload?.sessions)) {
      const next = new Set(evt.payload.sessions.map((r) => r?.sessionId).filter(Boolean));
      for (const sid of [...running]) if (!next.has(sid)) setRunning(sid, false);
      for (const r of evt.payload.sessions) {
        if (!r?.sessionId) continue;
        running.add(r.sessionId);
        ownState(r.sessionId).since = r.since ?? null;
      }
      dirty();
      recompute();
      return;
    }
    if (evt.kind === "opencode") {
      observeRaw(evt.payload);
      return;
    }
    if (evt.kind === "delegate.updated") {
      // Activity updates fire every ~10 s per job: only a change in WHICH jobs exist / their status / their windows
      // re-reads the session list.
      const before = jobsSignature(jobs);
      pendingJobs = refreshJobs()
        .then(async () => {
          dirty();
          if (jobsSignature(jobs) !== before) {
            // With a served baseline, only a rendered-tree change refreshes the list.
            if (lastProjects) recompute();
            else await d.onJobsChanged?.();
          }
        })
        .catch(() => {});
      return;
    }
    if (evt.kind === "usage-stopped.updated") {
      void refreshStopped().then(dirty);
      return;
    }
    if (evt.kind === "sync" && evt.payload?.changed?.projects) {
      dirty();
      if (nestingPending) {
        nestingPending = false;
        d.publish({ kind: "sessions.nesting", payload: {} });
      }
    }
  }

  /**
   * One session read: its parent (the edge) and — when `readSession` is wired — its title, directory and internal marker,
   * cached with it. `getSessionParent` alone (older wiring, tests) caches no info.
   * @returns {Promise<{status:"ok", parentID:string|null}|{status:"not-found"}|{status:"error"}>}
   */
  async function readNode(id) {
    if (typeof d.readSession !== "function") return d.getSessionParent(id);
    let rs;
    try {
      rs = await d.readSession(id);
    } catch {
      return { status: "error" };
    }
    if (!rs || rs.state === "unknown") return { status: "error" };
    if (rs.state === "missing") return { status: "not-found" };
    const s = rs.session ?? {};
    info.set(id, {
      title: typeof s.title === "string" ? s.title : "",
      directory: typeof s.directory === "string" && s.directory ? s.directory : null,
      internal: isMarkedInternal(s),
      routineId: typeof s.metadata?.manta?.routineId === "string" && s.metadata.manta.routineId ? s.metadata.manta.routineId : null,
    });
    boundMap(info, MAX_TREE_STATE);
    const changedAt = Number(s.time?.updated ?? s.time?.created);
    if (Number.isFinite(changedAt) && changedAt > 0) {
      updatedAt.delete(id);
      updatedAt.set(id, changedAt);
      boundMap(updatedAt, MAX_TREE_STATE);
    }
    return { status: "ok", parentID: typeof s.parentID === "string" && s.parentID ? s.parentID : null };
  }

  /** Walk one session's ancestry from opencode's own records. Returns false when any read could not be answered. */
  async function resolveChain(id, visited) {
    let cur = id;
    let complete = true;
    for (let depth = 0; depth < MAX_DEPTH && cur; depth++) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const r = await readNode(cur);
      if (r.status === "error") return false;
      if (r.status === "not-found") {
        parentOf.delete(cur); // the session was deleted: that edge is gone
        missing.add(cur);
        learning?.add(cur);
        break;
      }
      if (!r.parentID) {
        parentOf.delete(cur);
        rootIds.add(cur);
        learning?.add(cur);
        missing.delete(cur);
        break;
      }
      missing.delete(cur);
      touchEdge(cur, r.parentID);
      learning?.add(cur);
      // Stop once the parent is already known (its own chain was resolved earlier).
      if (rootIds.has(r.parentID) || parentOf.has(r.parentID)) break;
      cur = r.parentID;
    }
    return complete;
  }

  // ---- background reads for the tree: which windowless sessions may be rows --------------------------------------

  /** The `task` blocks of a parent's assistant timeline (cached briefly: many children share one parent). */
  async function taskBlocks(parent) {
    const hit = timelineCache.get(parent);
    if (hit && now() - hit.at < TIMELINE_CACHE_MS) return hit.blocks;
    const blocks = taskBlocksOf((await d.listRawTimeline(parent, { type: "assistant" })) ?? []);
    timelineCache.set(parent, { at: now(), blocks });
    boundMap(timelineCache, 200);
    return blocks;
  }

  /** Decide, once each, everything the exclusions need for one windowless session. Returns false when it could not conclude. */
  async function evaluateGate(sid) {
    if (!info.has(sid) || (!parentOf.has(sid) && !rootIds.has(sid))) {
      const r = await readNode(sid);
      if (r.status === "error") return false;
      if (r.status === "not-found") {
        missing.add(sid);
        return true;
      }
      if (r.parentID) touchEdge(sid, r.parentID);
      else {
        parentOf.delete(sid);
        rootIds.add(sid);
      }
      if (!info.has(sid)) return false; // no session reader wired: a windowless session can never be proven eligible
    }
    if (d.isInternalSession && !special.has(sid)) {
      try {
        const v = await d.isInternalSession(sid);
        special.set(sid, !!v);
        boundMap(special, MAX_TREE_STATE);
      } catch {
        return false; // a provenance store that cannot answer fails closed: not shown, retried
      }
    }
    const parent = parentOf.get(sid);
    const hasRecord = jobs.some((j) => j?.childSessionID === sid && !j.supersededBy);
    if (parent && hasRecord && inlineState.get(sid)?.state !== "inline" && inlineState.get(sid)?.state !== "no") {
      inlineState.set(sid, { state: "no", reads: 0 }); // a delegate record is background by definition
      boundMap(inlineState, MAX_TREE_STATE);
    }
    if (parent && !hasRecord && inlineState.get(sid)?.state !== "inline" && inlineState.get(sid)?.state !== "no") {
      if (typeof d.listRawTimeline !== "function") {
        inlineState.set(sid, { state: "inline", reads: 0 }); // cannot prove it is not inline: never a row
        return true;
      }
      let blocks;
      try {
        blocks = await taskBlocks(parent);
      } catch {
        return false; // an unreadable timeline keeps the session excluded
      }
      const kind = blocks.get(sid);
      if (kind) {
        inlineState.set(sid, { state: kind === "fg" ? "inline" : "no", reads: 0 });
      } else {
        // The block is stamped on the parent a moment after the child exists: several misses before "not a task child".
        const reads = (inlineState.get(sid)?.reads ?? 0) + 1;
        inlineState.set(sid, { state: reads >= NO_BLOCK_READS ? "no" : "unsure", reads });
        timelineCache.delete(parent);
        if (reads < NO_BLOCK_READS) return false;
      }
      boundMap(inlineState, MAX_TREE_STATE);
    }
    return true;
  }

  /** Run the background gate evaluations the tree asked for (throttled per session, bounded per pass), then recompute. */
  function retryGates(ms) {
    if (gateRetryPending) return;
    gateRetryPending = true;
    setTimer(() => {
      gateRetryPending = false;
      recompute();
    }, ms);
  }

  function triggerGates(need) {
    if (gateRunning || hydrating || !hydratedOnce || !need || need.size === 0) return;
    const t = now();
    const want = [];
    let retryIn = Infinity;
    for (const sid of need) {
      const last = gateAt.get(sid);
      const attempts = gateAttempts.get(sid) ?? 0;
      const gap = attempts === 0 ? 1000 : GATE_RETRY_MS[Math.min(attempts, GATE_RETRY_MS.length - 1)];
      if (last != null && t - last < gap) {
        retryIn = Math.min(retryIn, gap - (t - last) + 5);
        continue;
      }
      gateAt.set(sid, t);
      want.push(sid);
      if (want.length >= MAX_GATES_PER_PASS) break;
    }
    boundMap(gateAt, MAX_TREE_STATE);
    if (want.length === 0) {
      if (Number.isFinite(retryIn)) retryGates(retryIn);
      return;
    }
    gateRunning = true;
    void queueBackground(async () => {
      let unresolved = false;
      try {
        for (const sid of want) {
          let ok = false;
          try {
            ok = await evaluateGate(sid);
          } catch {
            ok = false;
          }
          if (ok) gateAttempts.delete(sid);
          else {
            gateAttempts.set(sid, (gateAttempts.get(sid) ?? 0) + 1);
            unresolved = true;
          }
        }
      } finally {
        gateRunning = false;
      }
      recompute();
      if (unresolved) retryGates(GATE_RETRY_MS[1] + 100);
    });
  }

  /** A raw opencode event that may carry a directory move (or a retitle) for a session the tree has read. */
  function observeRaw(raw) {
    const type = raw?.type;
    if (type !== "session.updated" && type !== "session.moved") return;
    const sid = raw.data?.sessionID ?? raw.data?.session?.id ?? raw.properties?.sessionID ?? raw.properties?.info?.id ?? raw.sessionID;
    const cur = typeof sid === "string" ? info.get(sid) : null;
    if (!cur) return;
    const dir = raw.data?.location?.directory ?? raw.data?.directory ?? raw.data?.session?.directory ?? raw.location?.directory ?? raw.properties?.info?.directory ?? null;
    if (typeof dir === "string" && dir) {
      if (dir !== cur.directory) {
        info.set(sid, { ...cur, directory: dir });
        recompute();
      }
      return;
    }
    const t = now();
    const last = infoRefreshAt.get(sid);
    if (last != null && t - last < INFO_REFRESH_MIN_MS) return;
    infoRefreshAt.set(sid, t);
    boundMap(infoRefreshAt, 1000);
    void queueBackground(async () => {
      const before = JSON.stringify(info.get(sid));
      await readNode(sid);
      if (JSON.stringify(info.get(sid)) !== before) recompute();
    });
  }

  /**
   * Rebuild what the events alone cannot say after a start or an opencode reconnect: which sessions are running
   * (a complete set — replaced, not merged) and the ancestry of every active session and every running job's child.
   * A read that fails keeps what is held, marks the hydration incomplete and retries on the 1/2/5/10 s backoff.
   */
  function hydrate() {
    if (hydrating) return hydrating;
    hydrating = (async () => {
      let complete = true;
      const live = (liveDuringHydration = new Map());
      // The old root / missing knowledge stays in force WHILE the walk runs (a pass in the middle must not read every
      // windowless row as "ancestry unknown" and drop it); what the walk did not re-learn is cleared once it is done.
      const stale = { roots: new Set(rootIds), missing: new Set(missing) };
      learning = new Set();
      try {
        const ids = await d.listActiveSessionIds();
        const next = new Set(ids);
        for (const sid of [...running]) if (!next.has(sid)) setRunning(sid, false);
        for (const id of ids) {
          running.add(id);
          // The interpreter knows when a turn started even if no frame has been seen since this process began.
          const since = d.runningSince?.(id);
          if (since != null && ownState(id).since == null) ownState(id).since = since;
        }
        // A turn that started or ended while the read was in flight is newer than the list.
        for (const [id, v] of live) {
          if (v.running) running.add(id);
          else setRunning(id, false);
          ownState(id).since = v.running ? (v.since ?? ownState(id).since) : null;
        }
      } catch {
        complete = false;
      }
      if (!(await refreshJobs())) complete = false;
      await refreshStopped();
      try { await d.pruneLinks?.(); } catch { complete = false; }
      // Candidates: the running set, every windowed session, every job child that still has a place in the tree,
      // every session with a pending ask, every session a link names.
      const seeds = new Set(running);
      for (const sid of d.windowedSessionIds()) seeds.add(sid);
      for (const j of jobs) if (j.childSessionID && !j.supersededBy && isLiveJob(j)) seeds.add(j.childSessionID);
      for (const sid of pendingAskIds()) seeds.add(sid);
      try {
        for (const sid of d.linkEndpoints?.() ?? []) seeds.add(sid);
      } catch {
        /* no link store yet */
      }
      const visited = new Set();
      for (const id of seeds) {
        if (!(await resolveChain(id, visited))) complete = false;
      }
      if (complete) {
        for (const sid of stale.roots) if (!learning.has(sid)) rootIds.delete(sid);
        for (const sid of stale.missing) if (!learning.has(sid)) missing.delete(sid);
      }
      learning = null;
      evictIfNeeded();
      dirty();
      hydratedOnce = true; // reads that failed leave their sessions unplaced (last-known / today's), never roots
      recompute();
      if (complete) {
        attempt = 0;
      } else {
        const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)];
        attempt += 1;
        retryPending = true;
        setTimer(() => {
          retryPending = false;
          void hydrate();
        }, delay);
      }
      return complete;
    })().finally(() => {
      hydrating = null;
      liveDuringHydration = null;
      learning = null;
    });
    return hydrating;
  }

  return {
    observe,
    hydrate,
    flush,
    /** Sessions the box believes are running a turn, from the event stream and the connect-time read (no opencode request). */
    runningSessionIds: () => [...running],
    /**
     * Is a subagent of one of these conversations running a turn, at any depth? A task's own session is not one: tasks are judged by their
     * records. `active`: the sessions running a turn, when the caller has read them.
     */
    subagentRunning(sessionIds, active = running) {
      const wanted = new Set(sessionIds);
      const tasks = new Set(jobs.filter((j) => j?.childSessionID && completionOwnerOf(j) === "manta").map((j) => j.childSessionID));
      for (const id of active) {
        let cur = id;
        for (let depth = 0; depth < MAX_DEPTH && !wanted.has(cur) && !tasks.has(cur); depth++) {
          cur = parentOf.get(cur);
          if (!cur) break;
          if (wanted.has(cur)) return true;
        }
      }
      return false;
    },
    /** The connect snapshot: the CURRENT payload of every windowed session (a full replacement for the client). */
    snapshotFrames() {
      const out = [];
      for (const [sessionId, payload] of allPayloads()) out.push({ kind: "stream", sub: "windowStatus", sessionId, payload });
      return out;
    },
    /** `sessions:window-status`: `{ [sessionId]: payload }` for every windowed session (full-replacement semantics). */
    windowStatusMap() {
      return Object.fromEntries(allPayloads());
    },
    /** The session list with each window's `job`. When the job NESTING it carries changes (a job window appears, nests,
     *  finishes or is superseded) a `sessions.nesting` frame follows the `sync` delta that carries the new list — the one
     *  signal a client that does not follow `sync` deltas refreshes on (activity-only `delegate.updated` frames never
     *  do), published AFTER the list is readable so that refresh sees it. */
    annotateProjects(projects) {
      lastProjects = projects;
      const res = computeAnnotated(projects);
      placement = res.placement;
      lastLayout = res.layout;
      if (res.graph) {
        // The nesting the tree decided with certainty is what an uncertain pass falls back to.
        for (const [key, parentKey] of res.layout.parentKeys) treeParents.set(key, parentKey);
        boundMap(treeParents, MAX_TREE_STATE);
      }
      const sig = treeSignature(res.out);
      if (nestingSig !== null && sig !== nestingSig) nestingPending = true;
      nestingSig = sig;
      if (res.graph) {
        resolveUnknown(res.unknown);
        triggerGates(res.layout.need);
        evaluateViewWindows(projects, res.graph);
      }
      touchRoleFacts();
      loadFoldersFor(res.folderNeed);
      loadEmptiness(res.emptyNeed);
      loadPersons();
      loadLedChatsFor(res.ledNeed);
      return d.threadResolver ? stampThreadIds(res.out, d.threadResolver()) : res.out;
    },
    /**
     * Seam for `sessions:materialize` (stage (b) second pass): where the row of `sessionId` — ANY member of its handoff
     * conversation — is placed in the last tree: the project its root sits in, the node's canonical session, and a directory a
     * holder window can start in (the session's own directory when opencode reported one, else the root window's pane path, else
     * the project's `defaultCwd`; the caller verifies it exists on disk). `null` when the session is not a shown row.
     * @param {string} sessionId
     * @returns {{ project: string, canonicalSessionId: string, cwd: string | null, rootPath: string | null, defaultCwd: string | null } | null}
     */
    placementOf(sessionId) {
      const hit = lastLayout?.placeIdx.get(sessionId);
      if (!hit) return null;
      const dir = hit.directory ?? null;
      return { project: hit.project, canonicalSessionId: hit.canonicalSessionId, cwd: dir ?? hit.rootPath ?? hit.defaultCwd ?? null, rootPath: hit.rootPath, defaultCwd: hit.defaultCwd };
    },
    async resolveAncestry(sid) {
      const visited = new Set();
      const pending = [sid];
      while (pending.length) {
        const current = pending.pop();
        const graph = buildGraph(lastProjects);
        for (const member of graph.chainInfo(current).members) {
          if (!await resolveChain(member, visited)) return false;
        }
        // Natural ancestry alone is insufficient for a cycle check: a persisted explicit edge
        // or a job caller may lead into an ancestor this process has not read yet.
        const fresh = buildGraph(lastProjects);
        for (const ancestor of fresh.walkUp(fresh.canon(current)).path) {
          if (!visited.has(ancestor)) pending.push(ancestor);
        }
      }
      return true;
    },
    canonicalSessionOf: (sid) => buildGraph(lastProjects).canon(sid),
    authoritativeParentOf(sid) {
      const graph = buildGraph(lastProjects);
      const node = graph.canon(sid);
      for (const m of graph.chainInfo(node).members) {
        for (const parent of [graph.rec.ruleOne.get(m), parentOf.get(m)]) {
          if (parent && graph.canon(parent) !== node) return graph.canon(parent);
        }
      }
      return null;
    },
    ancestorsOf(sid) {
      const graph = buildGraph(lastProjects);
      return graph.walkUp(graph.canon(sid)).path;
    },
    /** Re-read the role facts (routine runs, agent homes, topic roles, Manta's conversation) now, not when the minute is up; resolves once they are in. */
    async refreshRoleFacts() {
      await background; // a read already in flight started before the change that called us
      roleFactsAt = -Infinity;
      touchRoleFacts();
      await background;
    },
    /** Seam for the link store: a link was written / removed — re-derive the tree and re-send the statuses. */
    linksChanged() {
      dirty();
      recompute();
    },
    /** Resolves when background work (parent reads) queued so far has finished. */
    settleBackground: () => background,
    refreshJobs,
    /** Resolves once a job change in flight has reached the session list — so `tmux:list` read right after a
     *  `delegate.updated` frame already carries the new `job` fields. */
    settled: () => pendingJobs,
    // Test seams.
    _state: { running, parentOf, rootIds, missing, info, lingerUntil, inlineState, get hydratedOnce() { return hydratedOnce; }, own, get jobs() { return jobs; }, set jobs(v) { jobs = v; }, get stopped() { return stopped; }, set stopped(v) { stopped = new Set(v); }, get retryScheduled() { return retryPending; } },
  };
}
