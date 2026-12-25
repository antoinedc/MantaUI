// The session tree, client side (docs/superpowers/specs/2026-11-05-session-tree.md §3, §10). Pure helpers: the box decides what the rows are (`Project.tree`); the client flattens each
// root's descendants depth-first (pre-order) and falls back to `windows` when the box sends no tree. The rail that drew these rows is gone (UI build plan P11): what is left orders the
// windows for the keys and the ⌘K palette, reads a workspace's one conversation, and rolls a session's status up.

import type { Project, SessionTreeNode, TmuxWindow, WindowStatusPayload } from "../shared/types";
import type { WindowStatusUI } from "./store";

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

/** Can the app open this window? Only a conversation: terminals are no longer shown (spec 2026-12-23). The ONE rule the lists, shortcuts and start-up share. */
export const canOpenWindow = (w: Pick<TmuxWindow, "opencodeSessionId">): boolean => Boolean(w.opencodeSessionId);

/** The window the app picks on its own in a workspace: its tmux-active one, else its first — among those it can open. */
export function defaultWindowIndex(windows: TmuxWindow[]): number | undefined {
  return (windows.find((w) => w.active && canOpenWindow(w)) ?? windows.find(canOpenWindow))?.index;
}

/** Every window of a project in the order its session tree lists them (the windows' own order when the box sent no tree). ⌘1..9, ⌥⌘↑/↓ and the ⌘K palette walk these;
 *  virtual rows have no window and are reached by click. */
export function windowsInRailOrder(p: Project): TmuxWindow[] {
  const roots = projectTreeRoots(p);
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
