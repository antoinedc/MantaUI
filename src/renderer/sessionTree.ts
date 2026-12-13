// The session tree, client side (docs/superpowers/specs/2026-11-05-session-tree.md §3, §10). Pure helpers: the box
// decides what the rows are (`Project.tree`); the client flattens each root's descendants depth-first (pre-order)
// into one indentation band and falls back to `windows` + `job.parentWindowIndex` when the box sends no tree.

import type { Project, SessionTreeNode, TmuxWindow, WindowStatusPayload } from "../shared/types";
import { isHiddenEmptyChat, isRootRole } from "../shared/sessionRail.mjs";
import type { WindowStatusUI } from "./store";

/** A root row and the rows indented beneath it. `root` is null when the root window is pinned (it renders in the
 *  Pinned section) but its descendants still need a place in the workspace group, or when the root is work started by
 *  someone else that has no row of its own (`LOOSE_WORK_KEY`: all such work of a workspace is one group). `agentWork` is the live work (jobs, subagents, routine runs, agents'
 *  conversations) that started from this chat: it is drawn as one folded "Agent work · N" line, never as rows. */
export type RailGroup = { key: string; root: SessionTreeNode | null; kids: SessionTreeNode[]; agentWork: SessionTreeNode[] };

/** The key of a workspace's one combined "Agent work" group: live work with no chat above it. */
export const LOOSE_WORK_KEY = "agent-work";

/** What the rail needs to know about the moment: the window open in the main pane (it keeps its row whatever its role)
 *  and the clock (an empty chat older than an hour leaves). */
export type RailContext = { openWindowIndex?: number | null; now?: number };

function windowNode(w: TmuxWindow, project: string): SessionTreeNode {
  return {
    key: `window:${project}:${w.index}`,
    sessionId: w.opencodeSessionId,
    kind: "window",
    windowIndex: w.index,
    title: w.name,
    job: null,
    outside: false,
    children: [],
  };
}

/** A node's descendants, depth-first pre-order (the root itself excluded). */
export function flattenDescendants(node: SessionTreeNode): SessionTreeNode[] {
  const out: SessionTreeNode[] = [];
  const walk = (n: SessionTreeNode) => {
    for (const c of n.children) {
      out.push(c);
      walk(c);
    }
  };
  walk(node);
  return out;
}

/** The box's roots for a project, or null when it sent no (usable) tree — an older box, or an empty tree beside
 *  windows, which the box never means. The client then renders from `windows`. */
export function projectTreeRoots(p: Project): SessionTreeNode[] | null {
  return p.tree && p.tree.length > 0 ? p.tree : null;
}

/**
 * Rail layout for one project: root rows in display order, each with its flattened descendants.
 * Without a tree this is exactly the pre-tree rail: windows the box nested (`job.parentWindowIndex`) sit under that
 * window, sorted by index; a pinned root leaves the group with everything beneath it.
 * With a tree, a window the tree does not mention is appended as a root so it is never unreachable, and a pinned
 * root's descendants stay in the group (running work — virtual rows especially — is never hidden).
 *
 * Roles (consolidated work, phase 1): only a `chat` or `terminal` row is a root, and only a chat (or terminal) is drawn
 * beneath one. Everything else — a job, a subagent, a routine run, an agent's conversation — is not a row: while it is
 * live it is counted in its chat's `agentWork`. The window open in the main pane keeps its row, nested where it sat,
 * whatever its role; a chat with no message at all, older than an hour and not open, has no row. A node with no `role`
 * (an older box) is a chat. Live work whose root is not a chat still shows, all of it as ONE root-less group per workspace.
 */
export function buildRailGroups(p: Project, isPinned: (windowIndex: number) => boolean, ctx: RailContext = {}): RailGroup[] {
  const roots = projectTreeRoots(p);
  if (!roots) {
    const hidden = new Set<number>();
    const children = new Map<number, number[]>();
    for (const w of p.windows) {
      const parent = w.job?.parentWindowIndex;
      if (parent == null) continue;
      hidden.add(w.index);
      const arr = children.get(parent) ?? [];
      arr.push(w.index);
      children.set(parent, arr);
    }
    for (const arr of children.values()) arr.sort((x, y) => x - y);
    const groups: RailGroup[] = [];
    for (const w of p.windows) {
      if (isPinned(w.index) || hidden.has(w.index)) continue;
      const kids: SessionTreeNode[] = [];
      for (const idx of children.get(w.index) ?? []) {
        const cw = p.windows.find((x) => x.index === idx);
        if (cw) kids.push(windowNode(cw, p.tmuxSession));
      }
      groups.push({ key: `w${w.index}`, root: windowNode(w, p.tmuxSession), kids, agentWork: [] });
    }
    return groups;
  }

  const seen = new Set<number>();
  const mark = (n: SessionTreeNode) => {
    if (n.kind === "window" && n.windowIndex != null) seen.add(n.windowIndex);
  };
  for (const r of roots) {
    mark(r);
    for (const d of flattenDescendants(r)) mark(d);
  }
  const all = [...roots];
  for (const w of p.windows) if (!seen.has(w.index)) all.push(windowNode(w, p.tmuxSession));

  const now = ctx.now ?? Date.now();
  const isOpen = (n: SessionTreeNode) => n.kind === "window" && n.windowIndex != null && n.windowIndex === ctx.openWindowIndex;
  /** A chat / terminal row is drawn unless it is an old empty chat; any other row is drawn only while it is open. */
  const drawn = (n: SessionTreeNode) => (isRootRole(n.role) ? !isHiddenEmptyChat(n, now, isOpen(n)) : isOpen(n));

  // Topics (consolidated work, phase 3): in a workspace whose chat is the project chat (`projectChat`), the live work found under the
  // `topicSource` roots (the old conversations the migration turned into topics) joins that chat's "Agent work · N" line, not the loose
  // group. A box without the fields, or a workspace without a project chat, is phase 1 exactly.
  const projectChatRootKey = roots.find((r) => r.projectChat === true || flattenDescendants(r).some((d) => d.projectChat === true))?.key ?? null;
  const topicSourceWork: SessionTreeNode[] = [];

  const groups: RailGroup[] = [];
  let loose: RailGroup | null = null;
  for (const r of all) {
    const pinnedRoot = r.kind === "window" && r.windowIndex != null && isPinned(r.windowIndex);
    const desc = flattenDescendants(r);
    const rootDrawn = drawn(r);
    if (r.role === "topicSource" && projectChatRootKey !== null && r.key !== projectChatRootKey) {
      topicSourceWork.push(...(r.live === true ? [r] : []), ...desc.filter((n) => !isRootRole(n.role) && n.live === true));
      if (!rootDrawn) continue;
      // the one the founder has open keeps its row; its work is counted in the project chat's line above
      groups.push({ key: r.key, root: pinnedRoot ? null : r, kids: desc.filter(drawn), agentWork: [] });
      continue;
    }
    const kids = desc.filter(drawn);
    const agentWork = desc.filter((n) => !isRootRole(n.role) && n.live === true);
    // Live work started by something that has no row (a non-chat root nobody holds — the box places the tracker's work under the project's
    // led chat, so what is left has no chat to sit under): it still shows, but all of a workspace's such work is ONE "Agent work" line, never
    // one line per item.
    if (!isRootRole(r.role) && !rootDrawn && r.live === true) {
      agentWork.unshift(r);
      if (kids.length === 0) {
        if (!loose) {
          loose = { key: LOOSE_WORK_KEY, root: null, kids: [], agentWork: [] };
          groups.push(loose);
        }
        loose.agentWork.push(...agentWork);
        continue;
      }
    }
    groups.push({ key: r.key, root: pinnedRoot || !rootDrawn ? null : r, kids, agentWork });
  }
  if (topicSourceWork.length > 0) {
    const home = groups.find((g) => g.key === projectChatRootKey);
    if (home) {
      const have = new Set(home.agentWork.map((n) => n.key));
      home.agentWork = [...home.agentWork, ...topicSourceWork.filter((n) => !have.has(n.key))];
    } else {
      // the project chat has no group of its own (nothing to show for it): the work still shows, as the one loose line
      if (!loose) {
        loose = { key: LOOSE_WORK_KEY, root: null, kids: [], agentWork: [] };
        groups.push(loose);
      }
      loose.agentWork.push(...topicSourceWork);
    }
  }
  return groups.filter((g) => g.root !== null || g.kids.length > 0 || g.agentWork.length > 0);
}

/** The workspace's one conversation (live feedback, phase 3; contract C1), or null when the box sent none — or one this client can't read
 *  (no session id, an unknown dot): that workspace is then drawn as it always was. */
export type WorkspaceConversation = NonNullable<Project["conversation"]>;
const CONVERSATION_DOTS: ReadonlySet<string> = new Set(["waiting", "running", "idle"]);
const CONVERSATION_KINDS: ReadonlySet<string> = new Set(["project", "workspace", "manta"]);
export function workspaceConversation(p: Project): WorkspaceConversation | null {
  const c = p.conversation;
  if (!c || typeof c.sessionId !== "string" || c.sessionId === "") return null;
  if (!CONVERSATION_DOTS.has(c.dot) || !CONVERSATION_KINDS.has(c.kind)) return null;
  return c;
}

/** The conversation's window in this workspace, when the box named one that is still in the list (C4: otherwise it is opened with `sessions:materialize`). */
export function conversationWindowIndex(p: Project, c: WorkspaceConversation): number | null {
  return c.windowIndex != null && p.windows.some((w) => w.index === c.windowIndex) ? c.windowIndex : null;
}

/** Is the window on screen (`activeWindowIndex`, in this workspace) the conversation's? By its window, or by the session the window holds. */
export function isConversationOpen(p: Project, c: WorkspaceConversation, activeWindowIndex: number | null | undefined): boolean {
  if (activeWindowIndex == null) return false;
  if (c.windowIndex != null && c.windowIndex === activeWindowIndex) return true;
  return p.windows.some((w) => w.index === activeWindowIndex && w.opencodeSessionId === c.sessionId);
}

/** What sits under a workspace row that has a conversation: its terminal windows, and at most one transient row — the chat on screen when it
 *  is not the conversation (opened from a topic's Open, an "Earlier, in …" fold, a pin, a job). Every other chat is a topic of the conversation
 *  and has no row; the transient row goes as soon as the window on screen is another. */
export type WorkspaceRows = { terminals: SessionTreeNode[]; transient: SessionTreeNode | null };

export function buildWorkspaceRows(p: Project, c: WorkspaceConversation, isPinned: (windowIndex: number) => boolean, ctx: RailContext = {}): WorkspaceRows {
  const terminals: SessionTreeNode[] = [];
  let transient: SessionTreeNode | null = null;
  const isConversation = (n: SessionTreeNode) => n.sessionId === c.sessionId || (n.windowIndex != null && n.windowIndex === c.windowIndex);
  for (const g of buildRailGroups(p, isPinned, ctx)) {
    for (const n of g.root ? [g.root, ...g.kids] : g.kids) {
      if (n.kind !== "window" || n.windowIndex == null || isConversation(n)) continue;
      if (n.role === "terminal") terminals.push(n);
      else if (transient === null && n.windowIndex === ctx.openWindowIndex) transient = n;
    }
  }
  return { terminals, transient };
}

/** Window rows in the order the sidebar shows them (tree order when the box sent one) — ⌘1..9 and ⌥⌘↑/↓ walk
 *  these; virtual rows have no window and are reached by click. Without `ctx` every window is listed; with it
 *  (the keyboard paths) only the rows the sidebar draws are, in the order it draws them, so a key never lands on a
 *  row nobody can see. */
export function windowsInRailOrder(p: Project, ctx?: RailContext): TmuxWindow[] {
  const roots = projectTreeRoots(p);
  const conv = ctx ? workspaceConversation(p) : null;
  if (ctx && conv) {
    // a workspace with a conversation: its row (the conversation's window, when open), then its terminals and the one transient row
    const rows = buildWorkspaceRows(p, conv, () => false, ctx);
    const idx = [conversationWindowIndex(p, conv), ...rows.terminals.map((n) => n.windowIndex), rows.transient?.windowIndex];
    return idx.flatMap((i) => {
      const w = i == null ? undefined : p.windows.find((x) => x.index === i);
      return w ? [w] : [];
    });
  }
  if (!roots) return p.windows;
  const byIndex = new Map(p.windows.map((w) => [w.index, w]));
  const out: TmuxWindow[] = [];
  const taken = new Set<number>();
  const take = (n: SessionTreeNode) => {
    if (n.kind !== "window" || n.windowIndex == null || taken.has(n.windowIndex)) return;
    const w = byIndex.get(n.windowIndex);
    if (!w) return;
    taken.add(n.windowIndex);
    out.push(w);
  };
  if (ctx) {
    for (const g of buildRailGroups(p, () => false, ctx)) {
      if (g.root) take(g.root);
      for (const k of g.kids) take(k);
    }
    return out;
  }
  for (const r of roots) {
    take(r);
    for (const d of flattenDescendants(r)) take(d);
  }
  for (const w of p.windows) if (!taken.has(w.index)) out.push(w);
  return out;
}

/** The rail dot / tooltip inputs for a window-less row, from the box's per-session rollup. A row waits on you when its
 *  own ask or one anywhere beneath it does (`attention ?? attentionBelow`). */
export function virtualRowStatus(payload: WindowStatusPayload | undefined): WindowStatusUI | undefined {
  if (!payload) return undefined;
  const waiting = payload.attention ?? payload.attentionBelow ?? null;
  return {
    running: payload.running || payload.busy,
    subagents: payload.subagents,
    attention: waiting != null,
    attentionKind: waiting ?? undefined,
  };
}

/**
 * A window row's status: its own live status, rolled up with the box's per-session rollup. A chat window also reads as
 * running while a subagent or background job it started is still working (`busy`, `subagents`), and as waiting on you
 * when it, or anything beneath it, waits on a question / permission. A blocking ask outranks the soft "done" latch.
 */
export function windowRowStatus(own: WindowStatusUI | undefined, rollup: WindowStatusPayload | undefined): WindowStatusUI | undefined {
  if (!rollup) return own;
  const running = own?.running === true || rollup.busy;
  const ownBlocking = own?.attention === true && (own.attentionKind === "question" || own.attentionKind === "permission" || own.attentionKind === "blocked");
  const waiting = ownBlocking ? null : (rollup.attention ?? rollup.attentionBelow ?? null);
  if (!running && rollup.subagents === 0 && !own && waiting == null) return own;
  return {
    ...(own ?? { attention: false }),
    running,
    subagents: rollup.subagents,
    progressLabel:
      own?.running || own?.progressLabel?.trim() ? own?.progressLabel : rollup.busy ? "background work" : own?.progressLabel,
    ...(waiting != null ? { attention: true, attentionKind: waiting } : {}),
  };
}
