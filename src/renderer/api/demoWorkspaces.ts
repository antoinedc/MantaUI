// demoWorkspaces.ts — the `workspaces` demo state (live feedback, phase 3; docs/screens/consolidated-work/mockup-r4.html `renderSb`): this box's real workspaces, each
// one row in the Projects list when the box sends its `conversation` (contract live-feedback-phase-3-contract.md C1). `&variant=` picks the moment:
//
//   running    (default) Envie selected and running, ronda running, Leasebot waiting on you, the rest idle — the mockup's sidebar
//   waiting    three workspaces waiting on you
//   terminal   workspaces with terminal windows (Envie has two): each is an ordinary row under its workspace row
//   transient  an old chat (a topic's history) on screen: the one transient row under Envie
//   manta      the agents' workspace carries Manta's one conversation: its row opens it, no list, no "New conversation"
//   oldbox     no `conversation` anywhere (and no tree): today's sidebar, exactly
//   mixed      every workspace but "misc" (a brand-new empty one) has a conversation
//
// Served only in the `workspaces` state, so no other baseline moves. A workspace whose conversation has no window open (vcto, azcat) is opened with
// sessions:materialize, which a demo has no box to answer: its press says so in a toast rather than doing nothing.

import type { Project, SessionTreeNode, TmuxWindow } from "../../shared/types.js";
import { demoAgentList } from "./demoAgents.js";

export const WORKSPACES_VARIANTS = ["running", "waiting", "terminal", "transient", "manta", "oldbox", "mixed"] as const;
export type WorkspacesVariant = (typeof WORKSPACES_VARIANTS)[number];
export const pickWorkspacesVariant = (raw: string | null): WorkspacesVariant => ((WORKSPACES_VARIANTS as readonly string[]).includes(raw ?? "") ? (raw as WorkspacesVariant) : "running");

type Dot = "waiting" | "running" | "idle";
type Conv = NonNullable<Project["conversation"]>;

const node = (over: Partial<SessionTreeNode> & { key: string }): SessionTreeNode => ({ sessionId: null, kind: "window", windowIndex: null, title: over.key, job: null, outside: false, children: [], ...over });
const win = (index: number, name: string, sessionId: string | null, active = false): TmuxWindow => ({ index, name, active, paneCurrentPath: "/home/dev/projects", opencodeSessionId: sessionId });

type Spec = {
  name: string;
  /** The title of the workspace's chat: what the old sidebar showed and the new one must NOT. */
  chat: string;
  dot: Dot;
  kind?: Conv["kind"];
  /** No window open for the conversation (it is opened with sessions:materialize). */
  noWindow?: boolean;
  /** Extra old chats that became a topic's history, a job beneath the conversation, a terminal window. */
  oldChat?: string;
  job?: string;
  terminal?: string;
  /** A second terminal window (the `terminal` variant only). */
  terminal2?: string;
};

const SPECS: Spec[] = [
  { name: "envie", chat: "Quote addresses on two lines", dot: "running", oldChat: "Which map provider do we use?", job: "Dev · Finish the PDF template", terminal: "dev server", terminal2: "logs" },
  { name: "ronda", chat: "Tenant reminders weekly digest", dot: "running", job: "Dev · Weekly digest email" },
  { name: "Leasebot", chat: "Stripe / rent reconciliation", dot: "waiting", oldChat: "Late fee rules" },
  { name: "Capo", chat: "Fix the intake form", dot: "idle" },
  { name: "azcat", chat: "Catalogue import", dot: "idle", noWindow: true, kind: "workspace" },
  { name: "cantina", chat: "Audit notes", dot: "idle" },
  { name: "chevigne", chat: "Orders export", dot: "idle", terminal: "shell" },
  { name: "crypto-otc", chat: "Quote desk", dot: "idle" },
  { name: "manta", chat: "Sidebar redesign", dot: "idle", oldChat: "Rename sessions" },
  { name: "misc", chat: "Scratch", dot: "idle", kind: "workspace" },
  { name: "plugin-builder", chat: "Build the Figma plugin", dot: "idle" },
  { name: "projects_ethernal-main", chat: "Explorer indexing", dot: "idle", kind: "workspace" },
  { name: "vcto", chat: "Weekly review", dot: "waiting", noWindow: true, kind: "workspace" },
  { name: "bannerman-web-plugins", chat: "Plugin audit", dot: "idle", kind: "workspace" },
];

const dotFor = (s: Spec, v: WorkspacesVariant): Dot => {
  if (v === "waiting") return ["envie", "Leasebot", "vcto"].includes(s.name) ? "waiting" : "idle";
  return s.dot;
};

const sid = (name: string, what: string) => `ses_ws_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_${what}`;

function build(s: Spec, v: WorkspacesVariant): Project {
  const withConv = v !== "oldbox" && !(v === "mixed" && s.name === "misc");
  const windows: TmuxWindow[] = [];
  const tree: SessionTreeNode[] = [];
  const convSid = sid(s.name, "conv");
  // which window is on screen: Envie's conversation, unless the variant puts something else there
  // (a terminal on screen would replace the chat pane with xterm, which a demo has no pty for)
  const onScreen = s.name === "envie" ? (v === "transient" ? "old" : "conv") : null;
  let next = 0;
  let convWindow: number | null = null;
  if (!s.noWindow) {
    convWindow = next++;
    windows.push(win(convWindow, s.chat, convSid, onScreen === "conv"));
    tree.push(
      node({
        key: convSid,
        sessionId: convSid,
        windowIndex: convWindow,
        title: s.chat,
        role: "chat",
        ...(withConv ? { projectChat: true as const } : {}),
        children: s.job ? [node({ key: sid(s.name, "job"), sessionId: sid(s.name, "job"), kind: "virtual", title: s.job, role: "job", live: true })] : [],
      }),
    );
  } else {
    tree.push(node({ key: convSid, sessionId: convSid, kind: "virtual", title: s.chat, role: "chat", ...(withConv ? { projectChat: true as const } : {}) }));
  }
  if (s.oldChat) {
    const i = next++;
    const id = sid(s.name, "old");
    windows.push(win(i, s.oldChat, id, onScreen === "old"));
    tree.push(node({ key: id, sessionId: id, windowIndex: i, title: s.oldChat, role: withConv ? "topicSource" : "chat" }));
  }
  if (s.terminal) {
    const i = next++;
    windows.push(win(i, s.terminal, null, false));
    tree.push(node({ key: `window:${s.name}:${i}`, windowIndex: i, title: s.terminal, role: "terminal" }));
  }
  if (s.terminal2 && v === "terminal") {
    const i = next++;
    windows.push(win(i, s.terminal2, null));
    tree.push(node({ key: `window:${s.name}:${i}`, windowIndex: i, title: s.terminal2, role: "terminal" }));
  }
  const conv: Conv | null = withConv ? { sessionId: convSid, windowIndex: convWindow, kind: s.kind ?? "project", dot: dotFor(s, v) } : null;
  return {
    tmuxSession: s.name,
    defaultCwd: `/home/dev/projects/${s.name}`,
    attached: true,
    windows,
    // an old box sends neither the tree nor the field
    ...(v === "oldbox" ? {} : { tree }),
    ...(conv ? { conversation: conv } : {}),
  };
}

export function workspacesProjects(v: WorkspacesVariant): Project[] {
  const projects = SPECS.map((s) => build(s, v));
  if (v === "manta") {
    const id = "ses_ws_manta_chat";
    projects.push({
      tmuxSession: "manta-agents",
      defaultCwd: "/home/dev/.manta/agents/manta/home",
      attached: true,
      windows: [win(0, "Manta", id)],
      tree: [node({ key: id, sessionId: id, windowIndex: 0, title: "Manta", role: "chat" })],
      conversation: { sessionId: id, windowIndex: 0, kind: "manta", dot: "running" },
    });
  }
  return projects;
}

/** Window status, as the sidebar's legacy rows read it (an old box has nothing else; a new one draws the box's dot instead). */
export function workspacesStatus(v: WorkspacesVariant): Record<string, Record<number, { running: boolean; subagents: number; attention: boolean }>> {
  const out: Record<string, Record<number, { running: boolean; subagents: number; attention: boolean }>> = {};
  for (const s of SPECS) out[s.name] = { 0: { running: s.dot === "running", subagents: 0, attention: v === "oldbox" && s.dot === "waiting" } };
  return out;
}

export function createDemoWorkspacesApi() {
  return {
    agentsList: () => Promise.resolve(demoAgentList),
    // there is no box to open a conversation on: say so, never nothing
    sessionsMaterialize: () => Promise.resolve({ ok: false as const, reason: "failed" as const, message: "This is a demo: there is no box to open it on." }),
  };
}
