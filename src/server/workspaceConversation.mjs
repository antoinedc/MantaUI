// workspaceConversation.mjs — the one conversation of a workspace (live feedback, phase 3; contract C1, spec
// docs/specs/consolidated-work/2026-12-12-fix-design-topics-and-workspace-rows.md). The sidebar draws ONE row per workspace when the box puts
// `conversation: { sessionId, windowIndex, kind, dot }` on the workspace entry; this is the decision, pure and with no I/O. sessionStatus.mjs
// gathers the facts (loaded in the background, never per pass) and calls it once per workspace.
//
// Rules, in order:
//   - the agents' workspace → Manta's one conversation (`kind: "manta"`);
//   - a workspace for a project that has a project chat (its topics thread) → that chat (`kind: "project"`). The workspace's own folder project wins
//     when it has a thread; otherwise the project whose project-chat window sits in this workspace (the window is the stronger fact: it holds even when
//     the folder lookup finds nothing, e.g. airtranscript's chat in the `Capo` workspace); the window is the live session's own when it has one, else the
//     lowest window holding an earlier part of the chat;
//   - any other workspace (no project, or a project with no thread yet) → its newest chat (`kind: "workspace"`), never a side chat (a line's working
//     conversation);
//   - the dot also carries the chats of the workspace that the one-row rule leaves without a row: one of them asking is "waiting", one running is "running"
//     (an ask nobody can see would stall an agent silently). It uses the statuses the pass already has; nothing more is read;
//   - a fact that is not loaded yet → no conversation (the client then draws the workspace as it always did). A session is never guessed.

/** The tmux session that holds Manta's own conversations (same name as `AGENTS_TMUX_SESSION` in agents.mjs; a test pins them together). */
export const MANTA_WORKSPACE = "manta-agents";

const DOT_RANK = { idle: 0, running: 1, waiting: 2 };
/** The strongest of several dots: waiting beats running beats idle. */
export function strongestDot(...dots) {
  let best = "idle";
  for (const d of dots) if ((DOT_RANK[d] ?? 0) > DOT_RANK[best]) best = d;
  return best;
}

/** What a project's thread adds to the dot: a waiting topic is "waiting", a topic with work in progress is "running". Unknown (null) adds nothing. */
export function threadDot(thread) {
  if (thread?.waiting === true) return "waiting";
  if (thread?.inProgress === true) return "running";
  return "idle";
}

/** The lowest window index of this workspace that holds any of `ids`, or null. */
function windowHolding(windows, ids) {
  let best = null;
  for (const w of windows ?? []) {
    if (typeof w?.sessionId === "string" && ids.has(w.sessionId) && (best === null || w.index < best)) best = w.index;
  }
  return best;
}

/** A project chat's window: the live session's own when it has one, else the lowest window holding any other part of the chat (an earlier part of a handoff). */
function threadWindow(windows, thread) {
  return windowHolding(windows, new Set([thread.liveSessionId])) ?? windowHolding(windows, sessionsOfThread(thread));
}

/** The strongest dot among the chats of the workspace that are not the conversation shown (`shown` = every session id of it). Needs the chat roles to be known. */
function hiddenChatsDot(i, shown, rowDot) {
  if (i.chatsReady !== true) return "idle";
  let dot = "idle";
  for (const c of i.chats ?? []) {
    if (c && typeof c.sessionId === "string" && c.sessionId && !shown.has(c.sessionId)) dot = strongestDot(dot, rowDot(c.sessionId));
  }
  return dot;
}

const sessionsOfThread = (t) => new Set([t.liveSessionId, ...(Array.isArray(t.lineage) ? t.lineage : [])].filter((x) => typeof x === "string" && x));

/**
 * @param {object} i
 * @param {boolean} [i.isManta]  this is the agents' workspace
 * @param {{ sessionId: string|null, lineage?: string[] }|null|undefined} [i.manta]  the lead's one conversation (its live end and every part of its
 *   handoff chain); `sessionId: null` = it has none yet; null / undefined = not loaded
 * @param {Array<{ index: number, sessionId: string|null }>} i.windows  this workspace's windows
 * @param {Array<{ project: string, liveSessionId: string, lineage?: string[], waiting?: boolean|null, inProgress?: boolean|null }>|null|undefined} i.threads
 *   every project chat (topics thread); null / undefined = not loaded
 * @param {string|null|undefined} i.folderProject  the registry project of the workspace's folder; null = none; undefined = not looked up yet
 * @param {boolean} [i.chatsReady]  the facts a chat row's role depends on (routine runs, agent homes, topics) are loaded
 * @param {Array<{ sessionId: string, windowIndex: number|null, live?: boolean, empty?: boolean, activity?: number }>} [i.chats]  the chat-role roots of the workspace's tree
 * @param {(sessionId: string) => "waiting"|"running"|"idle"} [i.rowDot]  the conversation row's own status
 * @param {(sessionId: string) => boolean} [i.isSideChat]  a line's working conversation: never the one shown for a workspace
 * @returns {{ sessionId: string, windowIndex: number|null, kind: "project"|"workspace"|"manta", slug?: string, dot: "waiting"|"running"|"idle" }|null}  `slug`: the project, on `kind: "project"` only
 */
export function decideWorkspaceConversation(i) {
  const rowDot = i.rowDot ?? (() => "idle");
  if (i.isManta === true) {
    const m = i.manta;
    if (!m || typeof m.sessionId !== "string" || !m.sessionId) return null;
    const ids = new Set([m.sessionId, ...(Array.isArray(m.lineage) ? m.lineage : [])]);
    return { sessionId: m.sessionId, windowIndex: windowHolding(i.windows, ids), kind: "manta", dot: strongestDot(rowDot(m.sessionId), hiddenChatsDot(i, ids, rowDot)) };
  }
  if (!Array.isArray(i.threads) || i.folderProject === undefined) return null;

  const threads = i.threads.filter((t) => t && typeof t.project === "string" && typeof t.liveSessionId === "string" && t.liveSessionId);
  let thread = (i.folderProject && threads.find((t) => t.project === i.folderProject)) || null;
  let windowIndex = thread ? threadWindow(i.windows, thread) : null;
  if (!thread) {
    // no project of its own with a chat: the project whose chat has a window here (the lowest one when several do)
    for (const t of threads) {
      const idx = threadWindow(i.windows, t);
      if (idx !== null && (windowIndex === null || idx < windowIndex)) {
        thread = t;
        windowIndex = idx;
      }
    }
  }
  if (thread) return { sessionId: thread.liveSessionId, windowIndex, kind: "project", slug: thread.project, dot: strongestDot(rowDot(thread.liveSessionId), threadDot(thread), hiddenChatsDot(i, sessionsOfThread(thread), rowDot)) };

  // a workspace with no project chat: its newest chat. Needs the facts a chat row's role is decided from.
  if (i.chatsReady !== true) return null;
  const chats = (i.chats ?? []).filter((c) => c && typeof c.sessionId === "string" && c.sessionId && c.empty !== true);
  if (chats.length === 0) return null;
  chats.sort(
    (a, b) =>
      Number(b.live === true) - Number(a.live === true) ||
      (b.activity ?? 0) - (a.activity ?? 0) ||
      (b.windowIndex ?? -1) - (a.windowIndex ?? -1) ||
      (a.sessionId < b.sessionId ? -1 : 1),
  );
  const pick = chats.find((c) => !i.isSideChat?.(c.sessionId));
  if (!pick) return null;
  return { sessionId: pick.sessionId, windowIndex: pick.windowIndex ?? null, kind: "workspace", dot: strongestDot(rowDot(pick.sessionId), hiddenChatsDot(i, new Set([pick.sessionId]), rowDot)) };
}
