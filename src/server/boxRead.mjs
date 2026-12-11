// boxRead.mjs — the box's read-only "history & usage" gateway, served to every agent session as the `box_read` tool
// (POST /api/box-read).
//
// Cross-session reads (find and read other conversations, inspect a session, check plan usage, context state), box
// facts (projects, sessions, models, config) and git state — deterministic READ-ONLY verbs through ONE
// `dispatch(tool, args, ctx)` seam.
//
// Design rules:
//   - THIN proxies over existing engines. Every verb reuses an engine's injected I/O — nothing is reimplemented.
//   - Pure decision logic + injected I/O, no top-level side effects (like delegate.mjs / usage.mjs). The engine is
//     built by `createBoxRead(deps)`; tests inject fakes, index.mjs wires the real engines.
//   - NO verb writes state or dispatches work, and none may throw on a quiet box (empty board, no sessions, no usage
//     provider): dispatch returns `{ok:false, error}` instead of throwing for engine-level failures.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describeModel } from "../shared/modelGuide.mjs";
import { sourceLabel } from "./background/liveCard.mjs";
import {
  controlError,
  toControlError,
  assertNonEmptyString,
  createProjectIdentityAdapter,
  defaultObserveOpencodeProjectId,
} from "./projectIdentity.mjs";
import {
  contextProjects as defaultContextProjects,
  contextSearch as defaultContextSearch,
  contextAround as defaultContextAround,
} from "./boxReadContext.mjs";

// Sessions-list bound: the global opencode session enumeration is bounded server-side, truncation always visible.
export const SESSIONS_LIST_DEFAULT_LIMIT = 50;
export const SESSIONS_LIST_MAX_LIMIT = 200;

// ---------------------------------------------------------------------------
// Project + session reads. The ONE implementation behind box_read's `projects_*` / `sessions_*` verbs: `readControl` supplies the optional control records (archive flag, model
// override, revision); with none — the default — those fields read as empty.
// ---------------------------------------------------------------------------

export function createBoxReadOps({
  listProjects = async () => [],
  listSessions = async () => [],
  configGet = async () => ({}),
  gitStatus = remoteGitStatus,
  now = () => Date.now(),
  observeOpencodeProjectId = defaultObserveOpencodeProjectId,
  newId = () => randomUUID(),
  resolveProject = createProjectIdentityAdapter({
    configGet,
    observeOpencodeProjectId,
    persistProjectIdentity: async () => {
      throw new Error("box reads never persist project identity");
    },
    newId,
  }),
  readControl = async () => ({}),
} = {}) {
  // -------------------------------------------------------------------------
  // Shared read primitives (reads ONLY — no dispatch anywhere downstream)
  // -------------------------------------------------------------------------

  async function liveProjects() {
    return listProjects();
  }

  function projectRow(project, data) {
    const record = data ? (data.projects?.[project.tmuxSession] ?? null) : null;
    return {
      name: project.tmuxSession,
      cwd: project.defaultCwd,
      attached: !!project.attached,
      mantaOwned: !!project.mantaOwned,
      windows: (project.windows ?? []).map((w) => ({
        index: w.index,
        name: w.name,
        chat: typeof w.opencodeSessionId === "string" && !!w.opencodeSessionId,
        sessionID: w.opencodeSessionId ?? null,
        owner: w.owner ?? "user",
        worktreePath: w.worktreePath ?? null,
      })),
      archived: record ? record.archived === true : false,
      control: record ? { revision: record.revision, archived: record.archived === true, archivedAt: record.archivedAt ?? null } : null,
    };
  }

  function isDirty(porcelain) {
    return String(porcelain ?? "")
      .split("\n")
      .some((line) => line.trim().length > 0);
  }

  // Live window holding an opencode session, or null.
  function liveWindowFor(projects, sessionId) {
    for (const p of projects) {
      for (const w of p?.windows ?? []) {
        if (w?.opencodeSessionId === sessionId) return { project: p, window: w };
      }
    }
    return null;
  }

  // The global session enumeration (one bounded opencode call). Returns
  // `{ ok, items }`; ok:false means the source is unavailable — callers that
  // NEED existence proof throw provider_unavailable (fail closed).
  async function sessionItems() {
    try {
      const items = await listSessions();
      return { ok: true, items: Array.isArray(items) ? items : [] };
    } catch (error) {
      return { ok: false, error: toControlError(error) };
    }
  }

  function sessionSummary(item) {
    if (!item) return null;
    return {
      title: typeof item?.title === "string" ? item.title : null,
      cost: typeof item?.cost === "number" ? item.cost : null,
      tokens: item?.tokens ?? null,
      updated: item?.time?.updated ?? null,
      directory: typeof item?.directory === "string" ? item.directory : null,
      model: item?.info?.providerID && item?.info?.modelID ? `${item.info.providerID}/${item.info.modelID}` : null,
    };
  }

  // Resolve a session across all three sources (live window, opencode item,
  // control record). Exists in NONE → target_not_found. When the opencode
  // enumeration is unavailable and the session is not provably known
  // otherwise, fail closed with provider_unavailable.
  async function resolveSession(sessionId) {
    assertNonEmptyString(sessionId, "session");
    const projects = await liveProjects();
    const live = liveWindowFor(projects, sessionId);
    const data = await readControl();
    const record = data.sessions?.[sessionId] ?? null;
    if (live || record) {
      const { ok, items, error } = await sessionItems();
      const item = ok ? items.find((s) => s?.id === sessionId) ?? null : null;
      if (!ok && !live) {
        // A control-record-only session with no opencode proof: the record
        // may predate a deletion. Surface the source failure, not a guess.
        throw controlError("provider_unavailable", `cannot verify session "${sessionId}": ${error.message}`, { retrySafe: true });
      }
      return { sessionId, live, record, item, projects };
    }
    const { ok, items, error } = await sessionItems();
    if (!ok) {
      throw controlError("provider_unavailable", `cannot verify session "${sessionId}": ${error.message}`, { retrySafe: true });
    }
    const item = items.find((s) => s?.id === sessionId) ?? null;
    if (!item) {
      throw controlError(
        "target_not_found",
        `no session "${sessionId}" is live, recorded, or present in opencode history`,
        { retrySafe: false },
      );
    }
    return { sessionId, live: null, record: null, item, projects };
  }

  async function projectsList({ query, includeArchived = true } = {}) {
    const projects = await liveProjects();
    const data = await readControl();
    let rows = projects.map((p) => projectRow(p, data));
    if (typeof query === "string" && query.trim()) {
      const q = query.trim().toLowerCase();
      rows = rows.filter((r) => r.name.toLowerCase().includes(q) || String(r.cwd ?? "").toLowerCase().includes(q));
    }
    if (!includeArchived) rows = rows.filter((r) => !r.archived);
    return {
      ok: true,
      data: {
        projects: rows,
        total: rows.length,
        observedAt: new Date(now()).toISOString(),
        identity: "tmux-session", // the PROVEN Manta-side identity (see header)
      },
    };
  }

  async function projectsInspect({ project } = {}) {
    const projects = await liveProjects();
    const { project: resolved } = await resolveProject(projects, project, { persist: false });
    const data = await readControl();
    let dirty = null;
    try {
      dirty = isDirty(await gitStatus(resolved.defaultCwd));
    } catch {
      dirty = null; // non-git dir or git missing — visible as null, never a guess
    }
    return { ok: true, data: { ...projectRow(resolved, data), git: { dirty } } };
  }

  async function sessionsList({ project, includeArchived = true, limit = SESSIONS_LIST_DEFAULT_LIMIT } = {}) {
    const bounded = Math.max(1, Math.min(SESSIONS_LIST_MAX_LIMIT, Math.floor(Number(limit) || SESSIONS_LIST_DEFAULT_LIMIT)));
    const projects = await liveProjects();
    const data = await readControl();
    const { ok, items } = await sessionItems();
    const itemsById = new Map(ok ? items.filter((s) => s?.id).map((s) => [s.id, s]) : []);
    let rows = [];
    const seen = new Set();
    for (const p of projects) {
      for (const w of p?.windows ?? []) {
        if (typeof w?.opencodeSessionId !== "string" || !w.opencodeSessionId) continue;
        seen.add(w.opencodeSessionId);
        rows.push({ sessionId: w.opencodeSessionId, project: p.tmuxSession, windowIndex: w.index, windowName: w.name, live: true });
      }
    }
    for (const [sessionId, record] of Object.entries(data.sessions ?? {})) {
      if (seen.has(sessionId)) {
        const row = rows.find((r) => r.sessionId === sessionId);
        row.archived = record.archived === true;
        continue;
      }
      rows.push({ sessionId, project: record.window?.project ?? null, windowIndex: record.window?.windowIndex ?? null, windowName: null, live: false, archived: record.archived === true });
    }
    for (const item of itemsById.values()) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      rows.push({ sessionId: item.id, project: null, windowIndex: null, windowName: null, live: false, archived: false });
    }
    rows = rows.map((r) => {
      const record = data.sessions?.[r.sessionId] ?? null;
      const summary = sessionSummary(itemsById.get(r.sessionId));
      return {
        sessionID: r.sessionId,
        project: r.project ?? null,
        windowIndex: r.windowIndex ?? null,
        windowName: r.windowName ?? null,
        live: !!r.live,
        archived: r.archived === true || (record ? record.archived === true : false),
        model: record?.model ?? null,
        revision: record?.revision ?? null,
        title: summary?.title ?? null,
      };
    });
    if (project !== undefined) {
      const { project: resolved } = await resolveProject(projects, project, { persist: false });
      rows = rows.filter((r) => r.project === resolved.tmuxSession);
    }
    if (!includeArchived) rows = rows.filter((r) => !r.archived);
    rows.sort((a, b) => (a.live === b.live ? a.sessionID.localeCompare(b.sessionID) : a.live ? -1 : 1));
    return {
      ok: true,
      data: {
        sessions: rows.slice(0, bounded),
        total: rows.length,
        truncated: rows.length > bounded,
        observedAt: new Date(now()).toISOString(),
        identity: "tmux-session",
      },
    };
  }

  async function sessionsInspect({ session } = {}) {
    const resolved = await resolveSession(session);
    const data = await readControl();
    const record = data.sessions?.[resolved.sessionId] ?? null;
    const summary = sessionSummary(resolved.item);
    return {
      ok: true,
      data: {
        sessionID: resolved.sessionId,
        project: resolved.live?.project.tmuxSession ?? record?.window?.project ?? null,
        windowIndex: resolved.live?.window.index ?? record?.window?.windowIndex ?? null,
        windowName: resolved.live?.window.name ?? null,
        owner: resolved.live?.window.owner ?? null,
        worktreePath: resolved.live?.window.worktreePath ?? null,
        live: !!resolved.live,
        archived: record ? record.archived === true : false,
        revision: record?.revision ?? null,
        model: record?.model ?? null,
        title: summary?.title ?? null,
        directory: summary?.directory ?? null,
        cost: summary?.cost ?? null,
        tokens: summary?.tokens ?? null,
        updated: summary?.updated ?? null,
      },
    };
  }

  async function sessionsUsage({ session } = {}) {
    const resolved = await resolveSession(session);
    const summary = sessionSummary(resolved.item);
    return {
      ok: true,
      data: {
        sessionID: resolved.sessionId,
        cost: summary?.cost ?? null,
        tokens: summary?.tokens ?? null,
        updated: summary?.updated ?? null,
      },
    };
  }

  return {
    liveProjects,
    sessionItems,
    sessionSummary,
    resolveSession,
    isDirty,
    projectsList,
    projectsInspect,
    sessionsList,
    sessionsInspect,
    sessionsUsage,
  };
}


// The registrar shared by every project/session tool: wraps a verb so a thrown error becomes a stable
// `{ok:false, code, retrySafe, error}` answer. `mode` is the tool's declared mode ("auto" for reads).
export function controlToolRegistrar(register, mode) {
  return (name, description, params, run) =>
    register({
      name,
      description,
      params,
      mode,
      run: async (_ctx, args) => {
        try {
          return await run(args ?? {});
        } catch (error) {
          const err = toControlError(error);
          return { ok: false, code: err.code, retrySafe: err.retrySafe, error: err.message };
        }
      },
    });
}

/** Registers the five project/session read tools over `ops` (createBoxReadOps' result, or any object with the same methods). */
export function registerProjectSessionReadTools(register, ops) {
  const def = controlToolRegistrar(register, "auto");

  def(
    "projects_list",
    "List the box's projects (a project IS a tmux session: name + resolved cwd — the proven Manta-side identity). " +
      "Per project: cwd, windows (chat flag, opencode session id, owner user/job), archived flag, mantaOwned. " +
      "Optional substring query; includeArchived:false hides archived. Read-only.",
    {
      query: { type: "string", description: "Optional substring filter on name/cwd." },
      includeArchived: { type: "boolean", description: "Include archived projects (default true)." },
    },
    (args) => ops.projectsList(args),
  );
  def(
    "projects_inspect",
    "Inspect ONE project by its exact tmux session name: windows with stamps, git dirty state (plus its control record, " +
      "when it has one). Fails CLOSED on unknown/renamed/ambiguous names — never infers a target. Read-only.",
    { project: { type: "string", description: "The exact tmux session name." } },
    (args) => ops.projectsInspect(args),
  );
  def(
    "sessions_list",
    "List sessions: live chat windows (by project) and the opencode session enumeration — with the title and, when the box " +
      "keeps control records, the archived flag, model override and revision. Optional project filter. Read-only.",
    {
      project: { type: "string", description: "Optional exact project (tmux session) filter." },
      includeArchived: { type: "boolean", description: "Include archived sessions (default true)." },
      limit: { type: "number", description: "Max rows (default 50, max 200); truncated flag when cut." },
    },
    (args) => ops.sessionsList(args),
  );
  def(
    "sessions_inspect",
    "Inspect ONE session: project/window placement, title, directory, cost and token totals (plus the archive/model/" +
      "revision state of its control record, when it has one). Read-only.",
    { session: { type: "string", description: "The opencode session id." } },
    (args) => ops.sessionsInspect(args),
  );
  def(
    "sessions_usage",
    "Per-session cost and token totals (input/output) as opencode reports them. Read-only.",
    { session: { type: "string", description: "The opencode session id." } },
    (args) => ops.sessionsUsage(args),
  );
}

// ---------------------------------------------------------------------------
// The core verbs: what's running, transcripts, git, models, usage, plan mode, config, historical context
// ---------------------------------------------------------------------------

/**
 * Registers the core read verbs on `register`.
 *
 * @param {Function} register  ({name, description, params, mode?, run}) => void
 * @param {object} [deps] injected engine I/O — every verb reads through these:
 * @param {() => Promise<Array<object>>} [deps.listProjects]  tmux.listProjects
 * @param {(directory?: string) => Promise<Array<object>>} [deps.listSessions]  oc.listSessions
 * @param {(sessionId: string, opts?: object) => Promise<Array<object>>} [deps.listMessages]  oc.listMessages
 * @param {() => Promise<Array<object>>} [deps.listModels]  oc.listModels
 * @param {(sessionId: string) => Promise<string|null>} [deps.getSessionAgent]  oc.getSessionAgent
 * @param {() => Array<object>} [deps.listSnapshots]  usage.listSnapshots (synchronous polled cache)
 * @param {(opts: {candidates?: string[]}) => Promise<Array<object>>} [deps.usableModels]  which models can take a turn right now
 * @param {(opts?: object) => Promise<{records: Array<object>, lastLooked: number|null}>} [deps.listStopped]  stoppedStore.listStopped
 * @param {(opts: object) => Promise<{supported: boolean, hits: Array<object>}>} [deps.searchMessages]  messageSearch.searchMessages
 * @param {() => Promise<object>} [deps.configGet]  local.configGet
 * @param {(cwd: string) => Promise<string>} [deps.gitStatus]   porcelain or throw
 * @param {(cwd: string) => Promise<string|null>} [deps.gitBranch]  current branch or null
 * @param {(cwd: string, opts: object) => Promise<string>} [deps.gitLog]
 * @param {(name: string|null) => boolean} [deps.isPlanAgent]  shared planMode isPlanAgent
 * @param {(f: {project: string|null, origin: string|null, sinceMs: number, query: string|null, limit: number}) => Array<object>} [deps.backgroundItems]  the background-routing store's read (phase 4a)
 * @param {Function} [deps.contextProjects]  the historical-context services (default: boxReadContext.mjs)
 * @param {Function} [deps.contextSearch]
 * @param {Function} [deps.contextAround]
 * @param {() => number} [deps.now]
 * @returns {{summarizeProjects: Function}}  the project summarizer, for callers that add their own project verbs
 */
export function registerBoxReadCoreTools(register, deps = {}) {
  const {
    listProjects = async () => [],
    listSessions = async () => [],
    listMessages = async () => [],
    listModels = async () => [],
    getSessionAgent = async () => null,
    listSnapshots = () => [],
    usableModels = null,
    listStopped = async () => ({ records: [], lastLooked: null }),
    searchMessages = async () => ({ supported: false, hits: [] }),
    configGet = async () => ({}),
    gitStatus = remoteGitStatus,
    gitBranch = remoteGitBranch,
    gitLog = remoteGitLog,
    isPlanAgent = (name) => name === "plan" || name === "manta-plan",
    backgroundItems = null,
    contextProjects = defaultContextProjects,
    contextSearch = defaultContextSearch,
    contextAround = defaultContextAround,
    now = () => Date.now(),
  } = deps;

  // Best-effort branch resolver: one git call per distinct directory, cached.
  // Shared by list_sessions / list_projects so the per-project git state is
  // computed once, never per window.
  function makeBranchResolver() {
    const cache = new Map();
    return async function branchFor(dir) {
      if (!dir) return null;
      if (!cache.has(dir)) {
        let branch = null;
        try {
          branch = (await gitBranch(dir)) ?? null;
        } catch {
          branch = null;
        }
        cache.set(dir, branch);
      }
      return cache.get(dir);
    };
  }

  // -------------------------------------------------------------------------
  // What's running — list_sessions
  // -------------------------------------------------------------------------
  // Build a per-chat-session info map (model + directory) in one pass over
  // listSessions per distinct owning directory, so a session is never
  // queried per-window. Plan mode is resolved per chat window via
  // getSessionAgent (the same seed the plan-mode toggle uses).
  async function sessionInfoMap(projects) {
    const dirs = [];
    for (const p of projects) {
      for (const w of p?.windows ?? []) {
        const d = w?.paneCurrentPath || p?.defaultCwd;
        if (typeof d === "string" && d && !dirs.includes(d)) dirs.push(d);
      }
    }
    const info = new Map();
    const sessionsById = new Map();
    await Promise.all(
      dirs.map(async (dir) => {
        let sessions;
        try {
          sessions = await listSessions(dir);
        } catch {
          sessions = [];
        }
        for (const s of Array.isArray(sessions) ? sessions : []) {
          if (!s?.id) continue;
          sessionsById.set(s.id, s);
          if (!info.has(s.id)) {
            info.set(s.id, {
              model: s?.info?.providerID && s?.info?.modelID ? `${s.info.providerID}/${s.info.modelID}` : null,
              directory: dir,
            });
          }
        }
      }),
    );
    return { info, sessionsById };
  }

  async function summarizeProjects(raw) {
    const projects = Array.isArray(raw) ? raw : [];
    const { info } = await sessionInfoMap(projects);
    const branchFor = makeBranchResolver();
    return Promise.all(
      projects.map(async (p) => ({
        tmuxSession: p?.tmuxSession,
        defaultCwd: p?.defaultCwd,
        branch: await branchFor(p?.defaultCwd),
        windows: await Promise.all(
          (p?.windows ?? []).map(async (w) => ({
            index: w?.index,
            name: w?.name,
            active: !!w?.active,
            chat: typeof w?.opencodeSessionId === "string" && !!w?.opencodeSessionId,
            sessionID: w?.opencodeSessionId ?? null,
            model: w?.opencodeSessionId ? (info.get(w.opencodeSessionId)?.model ?? null) : null,
            branch: w?.opencodeSessionId ? await branchFor(w?.paneCurrentPath || p?.defaultCwd) : await branchFor(p?.defaultCwd),
          })),
        ),
      })),
    );
  }

  register({
    name: "list_sessions",
    description:
      "List what is running on the box: every project (tmux session) and its windows, " +
      "with whether each window is a chat session, its session model, and plan-mode " +
      "state. Read-only. Empty box returns []. Use this first to see the layout.",
    params: {},
    run: async (ctx, args) => {
      const projects = await listProjects();
      const { info, sessionsById } = await sessionInfoMap(projects);
      const branchFor = makeBranchResolver();

      const sessions = [];
      for (const p of Array.isArray(projects) ? projects : []) {
        for (const w of p?.windows ?? []) {
          if (typeof w?.opencodeSessionId !== "string" || !w.opencodeSessionId) continue;
          const sid = w.opencodeSessionId;
          const info_ = info.get(sid) ?? {};
          const s = sessionsById.get(sid);
          sessions.push({
            sessionID: sid,
            workspace: p?.tmuxSession,
            window: `${w?.index}${w?.name ? `:${w.name}` : ""}`,
            model: info_.model ?? null,
            planMode: !!isPlanAgent(await safeAgent(sid)),
            branch: await branchFor(info_.directory ?? w?.paneCurrentPath ?? p?.defaultCwd),
            directory: info_.directory ?? w?.paneCurrentPath ?? p?.defaultCwd ?? null,
            cost: s?.cost ?? null,
            tokens: s?.tokens ?? null,
            updated: s?.time?.updated ?? null,
          });
        }
      }
      return {
        ok: true,
        data: {
          projects: await summarizeProjects(projects),
          sessions,
          isEmpty: sessions.length === 0 && projects.length === 0,
        },
      };
    },
  });

  // getSessionAgent is best-effort (never throws); wrap defensively so a
  // transient opencode blip never fails the whole listing.
  async function safeAgent(sid) {
    try {
      return await getSessionAgent(sid);
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Transcripts — read_transcript / search_messages
  // -------------------------------------------------------------------------
  register({
    name: "read_transcript",
    description:
      "Read the conversation of a chat session (sessionID from list_sessions). Returns " +
      "a BOUNDED window: the most recent messages with role, token counts, time and a " +
      "truncated text preview (content is real, capped — never fabricated). Use to " +
      "understand what a session is working on.",
    params: {
      sessionID: { type: "string", description: "The opencode session id." },
      maxMessages: { type: "number", description: "Most recent N messages to return (default 30, max 100)." },
    },
    run: async (ctx, args) => {
      const sid = String(args?.sessionID ?? "");
      if (!sid) return { ok: false, error: "sessionID is required" };
      const limit = clampInt(args?.maxMessages, 30, 1, 100);
      let messages;
      try {
        messages = await listMessages(sid, { limit });
      } catch (e) {
        return { ok: false, error: `could not read transcript: ${e?.message ?? e}` };
      }
      const arr = Array.isArray(messages) ? messages : [];
      const recent = arr.slice(-limit).map((m) => ({
        role: m?.info?.role ?? null,
        tokens: m?.tokens ?? null,
        time: m?.time ?? null,
        preview: previewText(m),
      }));
      return {
        ok: true,
        data: {
          sessionID: sid,
          count: arr.length,
          truncated: arr.length > limit,
          messages: recent,
        },
      };
    },
  });

  register({
    name: "search_messages",
    description:
      "Search chat transcripts across every chat-mode window on the box using the same " +
      "engine as the ⌘F palette. Returns matches with snippet context grouped by session. " +
      "Read-only. An unsupported box (no node:sqlite) returns hits: [].",
    params: { query: { type: "string", description: "The search text." } },
    run: async (ctx, args) => {
      const q = String(args?.query ?? "");
      if (!q.trim()) return { ok: true, data: { query: q, hits: [] } };
      const projects = await listProjects();
      const sessionIds = [];
      for (const p of Array.isArray(projects) ? projects : []) {
        for (const w of p?.windows ?? []) {
          if (typeof w?.opencodeSessionId === "string" && w.opencodeSessionId) sessionIds.push(w.opencodeSessionId);
        }
      }
      let res;
      try {
        res = await searchMessages({ query: q, sessionIds });
      } catch (e) {
        return { ok: false, error: `search failed: ${e?.message ?? e}` };
      }
      return { ok: true, data: { query: q, supported: !!res?.supported, hits: res?.hits ?? [] } };
    },
  });

  // -------------------------------------------------------------------------
  // Git — git_status / git_branch / git_log
  // -------------------------------------------------------------------------
  async function resolveCwd(ctx, args) {
    if (typeof args?.cwd === "string" && args.cwd) return args.cwd;
    if (typeof ctx?.cwd === "string" && ctx.cwd) return ctx.cwd;
    const projects = await listProjects();
    const first = (Array.isArray(projects) ? projects : []).find((p) => p?.defaultCwd);
    return first?.defaultCwd ?? null;
  }

  register({
    name: "git_status",
    description:
      "Pending (uncommitted) changes in a project: git status --porcelain output and a " +
      "change count. cwd defaults to the caller's or the first box project. Read-only.",
    params: { cwd: { type: "string", description: "Optional repo directory." } },
    run: async (ctx, args) => {
      const cwd = await resolveCwd(ctx, args);
      if (!cwd) return { ok: true, data: { cwd: null, status: null, count: 0 } };
      let porcelain;
      try {
        porcelain = await gitStatus(cwd);
      } catch (e) {
        return { ok: false, error: `git status failed: ${e?.message ?? e}` };
      }
      const count = (porcelain ?? "").split("\n").filter((l) => l.length > 0).length;
      return { ok: true, data: { cwd, status: porcelain ?? "", count } };
    },
  });

  register({
    name: "git_branch",
    description:
      "The current git branch of a project. cwd defaults like git_status. Read-only.",
    params: { cwd: { type: "string", description: "Optional repo directory." } },
    run: async (ctx, args) => {
      const cwd = await resolveCwd(ctx, args);
      if (!cwd) return { ok: true, data: { cwd: null, branch: null } };
      let branch = null;
      try {
        branch = (await gitBranch(cwd)) ?? null;
      } catch {
        branch = null;
      }
      return { ok: true, data: { cwd, branch } };
    },
  });

  register({
    name: "git_log",
    description:
      "Recent git history of a project (default 10 commits, one line each with hash, " +
      "author and subject). cwd defaults like git_status. Read-only.",
    params: {
      cwd: { type: "string", description: "Optional repo directory." },
      n: { type: "number", description: "Number of commits (default 10, max 50)." },
    },
    run: async (ctx, args) => {
      const cwd = await resolveCwd(ctx, args);
      if (!cwd) return { ok: true, data: { cwd: null, log: null } };
      const n = clampInt(args?.n, 10, 1, 50);
      let log;
      try {
        log = await gitLog(cwd, { n, oneline: true });
      } catch (e) {
        return { ok: false, error: `git log failed: ${e?.message ?? e}` };
      }
      return { ok: true, data: { cwd, log: log ?? "" } };
    },
  });

  // -------------------------------------------------------------------------
  // Models / usage / stopped / per-session cost / context / plan mode / config
  // -------------------------------------------------------------------------
  register({
    name: "list_models",
    description:
      "The models available on this box (from opencode /provider filtered to connected), " +
      "each with its context-window limit and a rough capability tier (fast/balanced/deep). " +
      "Read-only.",
    params: {},
    run: async () => {
      let models;
      try {
        models = await listModels();
      } catch {
        models = [];
      }
      const data = (Array.isArray(models) ? models : []).map((m) => {
        const cat = describeModel(m?.providerID, m?.id);
        return {
          providerID: m?.providerID,
          modelID: m?.id,
          name: m?.name ?? m?.id ?? null,
          contextLimit: m?.limit?.context ?? null,
          tier: cat?.tier ?? null,
          blurb: cat?.blurb ?? null,
        };
      });
      return { ok: true, data: { models: data } };
    },
  });

  register({
    name: "get_usage",
    description:
      "The box's subscription plan usage (quota/credits/limits per provider) from the " +
      "already-polled usage cache — never triggers a new poll. Read-only. An untouched " +
      "or unsupported provider simply returns no snapshot.",
    params: {},
    run: async () => {
      let snaps;
      try {
        snaps = listSnapshots();
      } catch (e) {
        return { ok: false, error: `usage read failed: ${e?.message ?? e}` };
      }
      return { ok: true, data: { snapshots: (Array.isArray(snaps) ? snaps : []).map((s) => ({ ...s })) } };
    },
  });

  register({
    name: "usable_models",
    description:
      "Which models can take a turn RIGHT NOW. For each candidate returns {model, usable, reason, " +
      "resetsAt}: unusable when its plan usage limit is reached, its account is rate-limited/out of " +
      "credit/unauthorized, or its endpoint is dead — the same checks the router applies. `resetsAt` " +
      "(epoch ms) is when an exhausted plan recovers, when known. `candidates` = optional list of " +
      "\"provider/model\" ids; omitted → every routable model. Read-only.",
    params: { candidates: null },
    run: async (_ctx, args) => {
      if (typeof usableModels !== "function") return { ok: false, error: "usable_models is not wired" };
      const candidates = Array.isArray(args?.candidates) ? args.candidates.filter((c) => typeof c === "string" && c) : undefined;
      try {
        const rows = await usableModels({ candidates });
        return { ok: true, data: { models: rows, usable: rows.filter((r) => r.usable).map((r) => r.model) } };
      } catch (e) {
        return { ok: false, error: `usable_models failed: ${e?.message ?? e}` };
      }
    },
  });

  // -------------------------------------------------------------------------
  // Historical context — context_projects / context_search / context_around
  // -------------------------------------------------------------------------
  // THIN registrars over the boxReadContext services: caller args are forwarded VERBATIM so every validation
  // (observed-id filters, the forbidden Manta workspace key, cursor shape, server-side limits, the 24 KiB serialized
  // budget) comes from the ONE existing implementation. Outputs are the service envelope itself: {status, coverage,
  // observedAt, ...rows, nextCursor, truncated, omittedCount}. `status` (not a bare ok:false) is the deliberate
  // contract: it keeps ok / invalid_input / unsupported / source_unavailable / reference_expired DISTINCT for the
  // model. All identities are OBSERVED source ids (opencode's own project_id / session / message / part) carried with
  // projectMapping:"unmapped" — a DB projectID is never a Manta workspace id.
  register({
    name: "context_projects",
    description:
      "Historical session discovery over opencode's OWN SQLite store " +
      "— ALL sessions including closed/archived and child workers; no live window needed. " +
      "Filters use OBSERVED source ids: projectId/directory (a Manta workspace key is " +
      "rejected — mapping is unmapped), optional includeArchived/limit/cursor. Returns " +
      "sessions with stable source ids, projectId (semantics unverified), " +
      "projectMapping:'unmapped', coverage and observedAt. Read-only.",
    params: {
      projectId: { type: "string", description: "Observed opencode project_id filter (NOT a Manta workspace id)." },
      directory: { type: "string", description: "Exact session directory filter." },
      includeArchived: { type: "boolean", description: "Include archived/closed sessions (default true)." },
      limit: { type: "number", description: "Max sessions per page (default 20, max 50)." },
      cursor: { type: "string", description: "nextCursor from a previous page." },
    },
    run: async (ctx, args) => ({ ok: true, data: await contextProjects(args ?? {}) }),
  });

  register({
    name: "context_search",
    description:
      "Bounded newest-first text + tool-evidence search over opencode's OWN store (direct " +
      "source reads — no FTS/ranking index) — hits with stable session/message/part " +
      "source ids and snippets; finds closed/archived " +
      "child sessions too. query required; optional observed projectId/directory/sessionId " +
      "filters, limit (default 20, max 50) and cursor. Envelope status distinguishes " +
      "ok/invalid_input/unsupported/source_unavailable; truncation carries omitted-size " +
      "metadata, never silent. Read-only.",
    params: {
      query: { type: "string", description: "The search text (non-empty)." },
      projectId: { type: "string", description: "Observed opencode project_id filter (NOT a Manta workspace id)." },
      directory: { type: "string", description: "Exact session directory filter." },
      sessionId: { type: "string", description: "Restrict to one observed source session id." },
      limit: { type: "number", description: "Max hits per page (default 20, max 50)." },
      cursor: { type: "string", description: "nextCursor from a previous page." },
    },
    run: async (ctx, args) => ({ ok: true, data: await contextSearch(args ?? {}) }),
  });

  register({
    name: "context_around",
    description:
      "The chronological text/tool-evidence neighborhood of one message over opencode's " +
      "OWN store — before/after bounded (default 5 each, 40 messages incl. the " +
      "anchor), stable ids, per-part evidence capped with omitted-size metadata. " +
      "sessionId + messageId (observed source ids from context_search hits) required; " +
      "partId centers the anchor message's part window on that exact part. Read-only.",
    params: {
      sessionId: { type: "string", description: "Observed source session id." },
      messageId: { type: "string", description: "Observed source message id (the anchor)." },
      partId: { type: "string", description: "Optional observed part id to center the anchor's part window on." },
      before: { type: "number", description: "Messages before the anchor (default 5, max 39; 0 = anchor only)." },
      after: { type: "number", description: "Messages after the anchor (default 5, max 39)." },
    },
    run: async (ctx, args) => ({ ok: true, data: await contextAround(args ?? {}) }),
  });

  register({
    name: "usage_stopped",
    description:
      "Conversations the box stopped because a plan-usage limit was hit (the durable " +
      "stopped-store). Returns the records + the last-looked timestamp. Read-only.",
    params: {},
    run: async () => {
      let res;
      try {
        res = await listStopped();
      } catch (e) {
        return { ok: false, error: `stopped-store read failed: ${e?.message ?? e}` };
      }
      return { ok: true, data: { records: res?.records ?? [], lastLooked: res?.lastLooked ?? null } };
    },
  });

  register({
    name: "session_usage",
    description:
      "Per-session cost and token totals (input/output) for a chat session, read off the " +
      "opencode session list item. Read-only.",
    params: { sessionID: { type: "string", description: "The opencode session id." } },
    run: async (ctx, args) => {
      const sid = String(args?.sessionID ?? "");
      if (!sid) return { ok: false, error: "sessionID is required" };
      const { sessionsById } = await sessionInfoMap(await listProjects());
      const s = sessionsById.get(sid);
      if (!s) return { ok: false, error: `no such session: ${sid}` };
      return {
        ok: true,
        data: {
          sessionID: sid,
          cost: s?.cost ?? null,
          tokens: s?.tokens ?? null,
          updated: s?.time?.updated ?? null,
        },
      };
    },
  });

  register({
    name: "context_state",
    description:
      "The context state of a chat session: its model's context-window limit, the last " +
      "message's token usage, how long the session has been idle, and the configured " +
      "cache TTL (the same inputs the UI context pill uses). Read-only.",
    params: { sessionID: { type: "string", description: "The opencode session id." } },
    run: async (ctx, args) => {
      const sid = String(args?.sessionID ?? "");
      if (!sid) return { ok: false, error: "sessionID is required" };
      const { info, sessionsById } = await sessionInfoMap(await listProjects());
      const s = sessionsById.get(sid);
      const info_ = info.get(sid) ?? {};
      let models = [];
      try {
        models = await listModels();
      } catch {
        models = [];
      }
      const model = models.find((m) => m?.providerID === info_?.model?.split("/")[0] && m?.id === info_?.model?.split("/")[1]);
      let messages = [];
      try {
        messages = await listMessages(sid, { limit: 1 });
      } catch {
        messages = [];
      }
      const last = (Array.isArray(messages) ? messages : []).slice(-1)[0];
      const lastTime = last?.time ?? s?.time?.updated ?? null;
      const idleMs = typeof lastTime === "number" && lastTime > 0 ? Math.max(0, now() - lastTime) : null;
      let cfg = {};
      try {
        cfg = (await configGet()) ?? {};
      } catch {
        cfg = {};
      }
      return {
        ok: true,
        data: {
          sessionID: sid,
          model: info_?.model ?? null,
          contextLimit: model?.limit?.context ?? null,
          lastTokens: last?.tokens ?? null,
          idleMs,
          cacheTtlMs: cacheTtlMs(cfg?.cacheTtl),
        },
      };
    },
  });

  register({
    name: "session_plan_mode",
    description:
      "Whether a chat session is in plan mode (its active agent is the plan agent). " +
      "Read-only.",
    params: { sessionID: { type: "string", description: "The opencode session id." } },
    run: async (ctx, args) => {
      const sid = String(args?.sessionID ?? "");
      if (!sid) return { ok: false, error: "sessionID is required" };
      const agent = await safeAgent(sid);
      return { ok: true, data: { sessionID: sid, planMode: !!isPlanAgent(agent), agent } };
    },
  });

  const SECRET_KEYS = new Set(["groqApiKey", "boxToken", "apiKey", "token", "secret", "secretKey"]);

  function stripSecrets(obj) {
    if (!obj || typeof obj !== "object") return obj;
    if (Array.isArray(obj)) return obj.map(stripSecrets);
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEYS.has(k)) continue;
      out[k] = v && typeof v === "object" ? stripSecrets(v) : v;
    }
    return out;
  }

  function pickPath(obj, path) {
    if (!path) return obj;
    return String(path).split(".").reduce((acc, key) => (acc && typeof acc === "object" ? acc[key] : undefined), obj);
  }

  // -------------------------------------------------------------------------
  // Background messages that never reached a chat — background_items
  // -------------------------------------------------------------------------
  // A routed background message (a follow-up, a webhook, a plugin job, a message from another session) that ended quiet is shown nowhere; this is
  // how Manta answers "did anything come in about X?". It reads the box-side store only (src/server/background/store.mjs): no write, no channel.
  register({
    name: "background_items",
    description:
      "What the background check-ins decided about background messages (follow-ups, webhooks, plugin jobs, messages from other sessions), newest first: " +
      "when, project, source, what was decided (quiet / card / tell / ask / fallback) and the one-line summary. Quiet ones are shown nowhere else, so use this to answer " +
      "\"did anything come in about X?\". Read-only.",
    params: {
      project: { type: "string", description: "Optional project id (slug)." },
      origin: { type: "string", description: "Optional source: schedule, webhook, plugin, peer or tracker." },
      sinceHours: { type: "number", description: "How far back, in hours (default 168, max 720)." },
      query: { type: "string", description: "Optional text the summary must contain (case-insensitive)." },
      limit: { type: "number", description: "Most items to return (default 30, max 100)." },
    },
    run: async (_ctx, args) => {
      if (typeof backgroundItems !== "function") return { ok: true, data: { available: false, items: [], note: "Background message routing is not running on this box." } };
      const sinceHours = clampInt(args?.sinceHours, 168, 1, 720);
      const limit = clampInt(args?.limit, 30, 1, 100);
      const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
      let rows;
      try {
        rows = await backgroundItems({ project: text(args?.project), origin: text(args?.origin), sinceMs: sinceHours * 3_600_000, query: text(args?.query), limit });
      } catch (e) {
        return { ok: false, error: `background items read failed: ${e?.message ?? e}` };
      }
      const items = (Array.isArray(rows) ? rows : []).map((r) => ({
        at: new Date(r.at).toISOString(),
        project: r.project_slug,
        origin: r.origin,
        source: sourceLabel(r.origin),
        action: r.action,
        summary: r.summary ?? null,
        reason: r.reason ?? null,
        tokens_in: r.tokens_in ?? null,
        tokens_out: r.tokens_out ?? null,
      }));
      return { ok: true, data: { available: true, sinceHours, items } };
    },
  });

  register({
    name: "get_config",
    description:
      "Read this box's config.json. With no path returns the whole config with secret " +
      "fields scrubbed; with a dot path (e.g. \"defaultModel\") returns just that value. " +
      "Never returns secrets. Read-only.",
    params: { path: { type: "string", description: "Optional dot-path into the config." } },
    run: async (ctx, args) => {
      let cfg;
      try {
        cfg = (await configGet()) ?? {};
      } catch (e) {
        return { ok: false, error: `config read failed: ${e?.message ?? e}` };
      }
      // Scrub the WHOLE config before resolving the path: a path that lands directly on a secret key (a scalar)
      // must find nothing, exactly like an absent key.
      const scrubbed = stripSecrets(cfg);
      if (args?.path) return { ok: true, data: { path: args.path, value: pickPath(scrubbed, args.path) ?? null } };
      return { ok: true, data: { config: scrubbed } };
    },
  });

  return { summarizeProjects };
}

// ---------------------------------------------------------------------------
// The engine: the registry + dispatch seam behind POST /api/box-read
// ---------------------------------------------------------------------------

/**
 * An empty tool registry: `register({name, description, params?, mode?, run})` appends to `tools`;
 * `registerDescribeTools({description, prefixExample})` adds the `describe_tools` verb (it lists `tools`, optionally
 * by name prefix) and returns the finished name → tool map.
 */
export function createToolRegistry() {
  const tools = [];
  const register = (def) => {
    tools.push({ name: def.name, description: def.description, params: def.params ?? {}, mode: def.mode ?? "auto", run: def.run });
  };
  const registerDescribeTools = ({ description, prefixExample }) => {
    register({
      name: "describe_tools",
      description,
      params: { prefix: { type: "string", description: `Optional name prefix, e.g. ${prefixExample}.` } },
      run: async (_ctx, args) => ({
        ok: true,
        data: { tools: tools.filter((t) => t.name.startsWith(args?.prefix ?? "")).map(({ name, description: d, params, mode }) => ({ name, description: d, params, mode })) },
      }),
    });
    return new Map(tools.map((t) => [t.name, t]));
  };
  return { tools, register, registerDescribeTools };
}

/**
 * createBoxRead(deps) → the read-only verb registry + dispatch. `deps` are the core verbs' deps plus the project/session
 * reads' (`observeOpencodeProjectId`, `readControl`, …).
 *
 * @returns {{tools: Array<object>, listTools: Function, dispatch: Function}}
 */
export function createBoxRead(deps = {}) {
  const { tools, register, registerDescribeTools } = createToolRegistry();
  registerBoxReadCoreTools(register, deps);
  registerProjectSessionReadTools(register, createBoxReadOps(deps));
  const byName = registerDescribeTools({
    description: "Discover this tool's operations and their argument contracts. Read-only.",
    prefixExample: "projects_, sessions_, context_",
  });

  async function dispatch(name, args, ctx = {}) {
    const def = byName.get(String(name ?? ""));
    if (!def) {
      return { ok: false, error: `unknown box_read tool: ${name} (known: ${tools.map((t) => t.name).join(", ")})` };
    }
    try {
      return await def.run(ctx, args ?? {});
    } catch (e) {
      return { ok: false, error: `${def.name} failed: ${e?.message ?? e}` };
    }
  }

  return { tools, listTools: () => tools.map((t) => ({ ...t })), dispatch };
}

// ---------------------------------------------------------------------------
// Small local helpers (pure)
// ---------------------------------------------------------------------------

function clampInt(v, dflt, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function cacheTtlMs(ttl) {
  if (ttl === "5m") return 5 * 60_000;
  if (ttl === "1h") return 60 * 60_000;
  return null;
}

// First meaningful text from an opencode message part, capped. Real content,
// never invented — just bounded for the transcript tool.
function previewText(m) {
  if (!m || !Array.isArray(m.parts)) return null;
  let text = "";
  for (const p of m.parts) {
    if (p?.type === "text" && typeof p.text === "string") text += p.text;
    if (text.length >= 500) break;
  }
  text = text.trim();
  return text ? (text.length > 500 ? `${text.slice(0, 500)}…` : text) : null;
}

// ---------------------------------------------------------------------------
// Default git I/O (injectable). A plain spawn with a short timeout; index.mjs may inject the same engines as the
// rest of the box instead.
// ---------------------------------------------------------------------------

function runGit(args, cwd, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: timeoutMs }, (err, stdout) => {
      if (err) {
        const e = new Error(err.stderr?.trim() || err.message);
        e.status = err.code;
        reject(e);
        return;
      }
      resolve(String(stdout ?? ""));
    });
  });
}

export async function remoteGitStatus(cwd) {
  return runGit(["-C", cwd, "status", "--porcelain"], cwd);
}
async function remoteGitBranch(cwd) {
  const out = await runGit(["-C", cwd, "branch", "--show-current"], cwd);
  return out.trim() || null;
}
async function remoteGitLog(cwd, { n = 10, oneline = true } = {}) {
  const args = ["-C", cwd, "log", `--max-count=${n}`];
  if (oneline) args.push("--oneline");
  return runGit(args, cwd);
}
