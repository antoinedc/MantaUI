import {
  cloneElement,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactElement, ReactNode } from "react";
import { CalendarClock, ChevronRight, ChevronDown, Plus, X, Pin, Search, CirclePause, Radar } from "lucide-react";
import { useStore, flatSessions, type WindowStatusUI, type NewSessionDraft } from "./store";
import { nowMs, useAgeTick } from "./clock";
import { PaletteShell, useSelectedIntoView } from "./PaletteShell";
import { InboxPalette } from "./InboxPalette";
import type { Project, SessionClosePreview, SessionCloseResult, SessionTreeNode, TmuxWindow } from "../shared/types";
import {
  buildRailGroups,
  buildWorkspaceRows,
  conversationWindowIndex,
  isConversationOpen,
  virtualRowStatus,
  windowRowStatus,
  workspaceConversation,
  type RailGroup,
  type WorkspaceRows,
} from "./sessionTree";
import { UPDATE_BOX_NOTE_TEXT } from "./components/UpdateBoxNote";
import { useBoxCapability } from "./hooks/useBoxCapabilities";
import {
  classifyCacheAge,
  formatAge,
  fuzzySessionScore,
  isJobRow,
  resolvePin,
  projectForNavKey,
  selectCacheTtlMs,
  windowPinId,
  isUnknownChannelError,
} from "./chatUtils";
import { IS_WINDOWS, MOD_KEY } from "./platform";
import { SIDEBAR_WIDTH_PX } from "./explorer/layout";
import { jobRowHint, stepsChip } from "./jobProgress";
import { SessionRow as RailSessionRow, ROW_SELECTED } from "./SessionRow";
import { SidebarToggleButton } from "./SidebarToggle";
import { useRailGlide } from "./RailGlide";
import { ConfirmModal } from "./ConfirmModal";
import { Modal } from "./Modal";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import { Pill } from "./Pill";
import { AgentsSection, type MantaConversationRow } from "./AgentsSection";
import type { AgentsView } from "./agents/agentsView";
import { conversationDotFor, dotFor } from "./rowStatus";
import { WorkspaceRow } from "./WorkspaceRow";
import { FOCUS_COMPOSER_EVENT } from "./composerFocus";
import { newConversation, openConversation } from "./agents/conversationActions";
import { useAgentConversations } from "./agents/useAgentConversations";
import { useConversationStatus } from "./agents/useConversationStatus";
import { conversationOfSession } from "./agentConversations";
import { AgentWorkLine, type AgentWorkItem } from "./AgentWork";
import { AGENTS_TMUX_SESSION } from "./agentDispatch";
import { shouldShowStoppedMarker, unarmedStoppedCount } from "./usageResume";

const COLLAPSE_KEY = "manta:collapsed-projects";

const OPEN_SESSION_FAILED = "Couldn't open this session.";
const OUTSIDE_LABEL = "started outside Manta";
const OUTSIDE_TITLE = "Driven from outside Manta (a script or another tool)";

// Roving-focus key of a window-less row. The `vrt:` prefix is 4 characters like `win:` / `job:`, so
// `projectForNavKey` reads its project the same way; the node key (a session id) never contains a colon.
function virtualNavKey(project: string, node: SessionTreeNode): string {
  return `vrt:${project}:${node.key}`;
}

// Roving-focus key of a workspace's row in the Projects list (the one with a conversation). `projectForNavKey` reads its project the same way as a group's.
const conversationNavKey = (project: string): string => `conv:${project}`;

// The roving-focus key of a tree node, or null when it names nothing the rail can show (a window row whose window
// is not in the project's list).
function nodeNavKey(p: Project, node: SessionTreeNode, child: boolean): string | null {
  if (node.kind === "virtual") return virtualNavKey(p.tmuxSession, node);
  if (node.windowIndex == null || !p.windows.some((w) => w.index === node.windowIndex)) return null;
  return `${child ? "job" : "win"}:${p.tmuxSession}:${node.windowIndex}`;
}

// Shared confirm-delete union (BET-414: extracted to kill the jscpd clone that
// appeared in WindowRow + JobChildRow prop types).
type CloseExpect = { opencodeSessionId: string | null; worktreePath: string | null };
type ConfirmDeleteFor =
  // `expect`: the window the user is confirming, captured when the confirm opens — the box refuses the close if the
  // index has come to name another window by the time it is confirmed (WS11 D6 review).
  | { kind: "session"; project: string; index: number; name: string; expect?: CloseExpect }
  | { kind: "project"; project: string }
  // The box asked: a single-window close found a dirty worktree (nothing was killed yet).
  | { kind: "worktree-dirty"; project: string; index: number; name: string; expect: CloseExpect; ask: Extract<SessionCloseResult, { needsConfirm: unknown }>["needsConfirm"] }
  | null;

function loadCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSE_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

export type SidebarHandle = {
  openNewProject: () => void;
  openNewSessionInActive: () => void;
  openPalette: () => void;
};

type Props = {
  onOpenSettings: () => void;
  // BET-417: the rail + / + per-project + open the NewSessionScreen instead
  // of an inline form. null = new-project mode; a string = new-session mode.
  onNewProject: () => void;
  onNewSessionInProject: (projectName: string) => void;
  // BET-1049: open the "resume after limit reset" modal from the sidebar
  // header pill (the durable indicator of stopped conversations).
  onOpenResumeModal: () => void;
  // Routines entry (spec §7): one nav row, never one per run. Clicking
  // opens the Routines pane; `routinesBadge` is the summary's counts (red =
  // runs that need you, blue = unread reports; both hidden at 0).
  onOpenRoutines: () => void;
  routinesBadge: { needsYou: number; unread: number };
  /** The Routines pane is the visible view (selected-row state). */
  routinesOpen?: boolean;
  // Agent screens (spec §1.1): the Needs you / Fleet rows and the agent rows open the agent pages. `agentsView` is the page
  // showing now (selected row), `needsBadge` the Needs you row's red number / blue dot, `fleetCount` the Fleet row's number, `onOpenAgents` opens a page (an agent row → its profile).
  agentsView: AgentsView;
  needsBadge: { decisions: number; questionDot: boolean };
  /** Tasks in progress, box-wide (the Fleet row's number). */
  fleetCount: number;
  onOpenAgents: (view: AgentsView) => void;
  /** ⌘B: the sidebar slides away but stays mounted (`inert`, so nothing in it is reachable). */
  hidden?: boolean;
  /** The work-modes rail (shell/WmSidebar.tsx): drawn instead of the header, the session tree and the footer below, while the palette, the confirms and the keys stay this component's. */
  wmRail?: ReactNode;
};

export const Sidebar = forwardRef<SidebarHandle, Props>(function Sidebar(
  { onOpenSettings, onNewProject, onNewSessionInProject, onOpenResumeModal, onOpenRoutines, routinesBadge, routinesOpen = false, agentsView, needsBadge, fleetCount, onOpenAgents, hidden = false, wmRail },
  ref,
) {
  // BET-730: per-field selectors, never a bare useStore() — a no-selector
  // destructure re-renders the whole sidebar tree (and the App render that
  // hosts it) on EVERY store write, incl. each streaming transcript splice.
  const projects = useStore((s) => s.projects);
  // The agents' own tmux session ("manta-agents") holds their direct chats; it
  // stays in the store so selecting one works, but is not a workspace to list.
  const workspaceProjects = useMemo(
    () => projects.filter((p) => p.tmuxSession !== AGENTS_TMUX_SESSION),
    [projects],
  );
  const activeProjectName = useStore((s) => s.activeProjectName);
  const activeWindowByProject = useStore((s) => s.activeWindowByProject);
  const status = useStore((s) => s.status);
  const jobs = useStore((s) => s.jobs);
  // The box's per-session rollup (busy beneath, direct subagents) — WS11 D7. Empty on an older box.
  const windowStatusBySession = useStore((s) => s.windowStatusBySession);
  const usageStopped = useStore((s) => s.usageStopped);
  // BET-1049: the conversations currently stopped by a provider limit (the
  // box-side record). Conversation ids → the set for O(1) row-marker lookups;
  // the pill counts only the ones still asking for a decision (not armed).
  const stoppedConversations = useMemo(
    () => new Set(usageStopped.map((r) => r.conversation)),
    [usageStopped],
  );
  const unarmedStoppedCountVal = useMemo(() => unarmedStoppedCount(usageStopped), [usageStopped]);
  const setActive = useStore((s) => s.setActive);
  const storeActivateWindow = useStore((s) => s.activateWindow);
  const refresh = useStore((s) => s.refresh);
  const backgroundSyncing = useStore((s) => s.backgroundSyncing);
  const pinnedWindows = useStore((s) => s.pinnedWindows);
  const recentWindows = useStore((s) => s.recentWindows);
  const togglePin = useStore((s) => s.togglePin);
  const drafts = useStore((s) => s.drafts);
  const activeDraftId = useStore((s) => s.activeDraftId);
  // A draft is the active VIEW (App renders NewSessionScreen for it), so no
  // real session row is current. The project GROUP header keeps its tint — a
  // project-scoped draft genuinely lives inside that project.
  const rowsSelectable = activeDraftId == null;
  const setActiveDraft = useStore((s) => s.setActiveDraft);
  const dismissDraft = useStore((s) => s.dismissDraft);
  // Downloaded desktop auto-update (BET-416 §E): signalled as a dot on the
  // Settings entry, not a full-width bar.
  const updateAvailable = useStore((s) => s.updatePrompt != null);
  // BET-723: sidebar errors/notices surface as global toasts, not native alert().
  const pushAppToast = useStore((s) => s.pushAppToast);

  const showError = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    pushAppToast({ tone: "error", message: msg });
  };

  const showNotice = (msg: string) => {
    pushAppToast({ tone: "info", message: msg });
  };

  // The lead's conversations (Manta's chats outside any project, listed under its row in the Agents section; the rail hides the agents'
  // workspace). The read refreshes when the agents' windows change (a conversation opened, started, handed off or deleted) as well as on the
  // box's hints and a slow poll; a press reports both outcomes (a window opens, or a toast says why not).
  const agentWindows = projects.find((p) => p.tmuxSession === AGENTS_TMUX_SESSION)?.windows;
  const conversationsRead = useAgentConversations();
  const conversationStatus = useConversationStatus();
  const [busyAgent, setBusyAgent] = useState<string | null>(null);
  const activeAgentWindow = activeProjectName === AGENTS_TMUX_SESSION ? agentWindows?.find((w) => w.index === activeWindowByProject[AGENTS_TMUX_SESSION]) : undefined;
  const selectedConversationId = conversationOfSession(conversationsRead.data, activeAgentWindow?.opencodeSessionId)?.id ?? null;
  const runConversationAction = async (slug: string, what: string, fn: () => Promise<unknown>) => {
    if (busyAgent) return;
    setBusyAgent(slug);
    try {
      await fn();
      void conversationsRead.reload();
    } catch (e) {
      showError(new Error(`Couldn't ${what}: ${e instanceof Error ? e.message : String(e)}`));
    } finally {
      setBusyAgent(null);
    }
  };

  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  // Which chats have their "Agent work" line opened. Closed by default; kept per row for as long as the app runs.
  const [agentWorkOpen, setAgentWorkOpen] = useState<ReadonlySet<string>>(() => new Set());

  const [confirmDeleteFor, setConfirmDeleteForRaw] = useState<ConfirmDeleteFor>(null);
  // WS11 D6 (S10): the close flow lives on the box. An older box has none, so a close request says so
  // instead of running a client-side orchestration that no longer exists.
  const closeCapability = useBoxCapability("sessions-close-1");
  const setConfirmDeleteFor = (c: ConfirmDeleteFor) => {
    if (c && c.kind !== "worktree-dirty" && closeCapability === false) {
      showNotice(UPDATE_BOX_NOTE_TEXT);
      return;
    }
    if (c && c.kind === "session" && !c.expect) {
      const { project, index } = c;
      const w = projects.find((p) => p.tmuxSession === project)?.windows.find((x) => x.index === index);
      c = { ...c, expect: { opencodeSessionId: w?.opencodeSessionId ?? null, worktreePath: w?.worktreePath ?? null } };
    }
    setConfirmDeleteForRaw(c);
  };
  // A box that predates the close flow answers "unknown rpc channel": say to update it, never the raw text.
  const showCloseError = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    if (isUnknownChannelError(msg)) showNotice(UPDATE_BOX_NOTE_TEXT);
    else showError(e);
  };
  // The box's confirm copy for the session/project being closed (null until it arrives).
  const [closeCopy, setCloseCopy] = useState<SessionClosePreview | null>(null);
  const confirmKey =
    confirmDeleteFor?.kind === "session"
      ? `s:${confirmDeleteFor.project}:${confirmDeleteFor.index}`
      : confirmDeleteFor?.kind === "project"
        ? `p:${confirmDeleteFor.project}`
        : null;
  useEffect(() => {
    setCloseCopy(null);
    const c = confirmDeleteFor;
    if (!c || (c.kind !== "session" && c.kind !== "project")) return;
    let cancelled = false;
    window.api
      .sessionsClosePreview({ project: c.project, ...(c.kind === "session" ? { windowIndex: c.index } : {}) })
      .then((p) => {
        if (!cancelled) setCloseCopy(p);
      })
      .catch((e) => {
        if (cancelled) return;
        setConfirmDeleteForRaw(null);
        showCloseError(e);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmKey]);

  const [renameTarget, setRenameTarget] = useState<
    { kind: "project"; old: string } | { kind: "window"; project: string; index: number; old: string } | null
  >(null);
  const [renameValue, setRenameValue] = useState("");

  // BET-414: ⌘K session palette.
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteSel, setPaletteSel] = useState(0);
  // BET-795: the work inbox (⌘K → Inbox). Rendered as a PaletteShell sibling
  // of the command palette; opened from the command palette's Inbox entry.
  const [inboxOpen, setInboxOpen] = useState(false);

  // BET-414: keyboard tree-nav focus (roving tabindex). `focusedKey` is the
  // row that currently holds tabIndex=0; ArrowUp/Down moves it along the
  // computed nav order. Keys: `pin:<id>` | `group:<session>` | `win:<session>:<idx>`
  // | `job:<session>:<idx>`.
  const [focusedKey, setFocusedKey] = useState<string | null>(null);

  const railGlide = useRailGlide();

  useEffect(() => {
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed]));
  }, [collapsed]);

  useImperativeHandle(ref, () => ({
    openNewProject: () => onNewProject(),
    openNewSessionInActive: () => {
      // ⌘T follows rail focus first (BET-937): the project the user is
      // actually looking at, then the active project, else nothing. A pin
      // resolves via resolvePin; win/job/group keys name their session
      // directly.
      let target: string | null = projectForNavKey(focusedKey);
      if (!target && focusedKey?.startsWith("pin:")) {
        target = resolvePin(projects, focusedKey.slice("pin:".length))?.project.tmuxSession ?? null;
      }
      target ??= activeProjectName;
      if (target) {
        // A workspace with one conversation (live feedback, phase 3): ⌘T opens it and puts the cursor in its message box — no new chat is made.
        const workspace = projects.find((p) => p.tmuxSession === target);
        if (workspace && workspaceConversation(workspace)) {
          void openWorkspaceConversation(workspace, true);
          return;
        }
        onNewSessionInProject(target);
        setCollapsed((prev) => {
          const next = new Set(prev);
          next.delete(target);
          return next;
        });
      }
    },
    openPalette: () => {
      setPaletteOpen(true);
      setPaletteQuery("");
      setPaletteSel(0);
    },
  }));

  const toggleCollapse = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const activateWindow = async (proj: Project, idx: number): Promise<boolean> => {
    // Preserve this site's existing guard: only tell the box to select the
    // window when the project is ALREADY active (its PTY is mounted). When
    // switching into a different project, setActive alone lands the store
    // view; the box PTY is (re)spawned on project switch.
    if (proj.tmuxSession === activeProjectName) {
      try {
        await storeActivateWindow(proj.tmuxSession, idx);
      } catch (e) {
        showError(e);
        return false;
      }
    } else {
      setActive(proj.tmuxSession, idx);
    }
    return true;
  };

  // Run the close on the box and show what it reports: the kept-worktree notice and a toast per warning. A
  // single-window close with a dirty worktree comes back as `needsConfirm` (nothing was killed).
  const runClose = async (
    target: { project: string; index?: number; name?: string; expect?: CloseExpect },
    dirtyWorktree?: "remove" | "keep",
  ) => {
    setConfirmDeleteForRaw(null);
    try {
      const res = await window.api.sessionsClose({
        project: target.project,
        ...(target.index != null ? { windowIndex: target.index } : {}),
        ...(dirtyWorktree ? { dirtyWorktree } : {}),
        ...(target.index != null && target.expect ? { expect: target.expect } : {}),
      });
      if (res.ok === false && "needsConfirm" in res) {
        setConfirmDeleteForRaw({
          kind: "worktree-dirty",
          project: target.project,
          index: target.index ?? 0,
          name: target.name ?? "",
          expect: target.expect ?? { opencodeSessionId: null, worktreePath: null },
          ask: res.needsConfirm,
        });
        return;
      }
      if (res.ok === false) {
        showError(new Error(res.error));
        return;
      }
      await refresh();
      if (res.notice) showNotice(res.notice);
      for (const w of res.warnings) showError(new Error(w));
    } catch (e) {
      showCloseError(e);
    }
  };

  const startRename = (target: NonNullable<typeof renameTarget>, current: string) => {
    setRenameTarget(target);
    setRenameValue(current);
  };

  const commitRename = async () => {
    if (!renameTarget) return;
    const newName = renameValue.trim();
    if (!newName || newName === renameTarget.old) {
      setRenameTarget(null);
      return;
    }
    try {
      if (renameTarget.kind === "project") {
        const renamed = await window.api.tmuxRenameSession({
          oldName: renameTarget.old,
          newName,
          returnName: true,
        });
        // The box reports the name it actually gave the project (tmux-safe); an older box answers a bare list.
        const finalName = Array.isArray(renamed) ? newName : renamed.name;
        if (activeProjectName === renameTarget.old) setActive(finalName);
      } else {
        await window.api.tmuxRenameWindow({
          sessionName: renameTarget.project,
          windowIndex: renameTarget.index,
          newName,
        });
      }
      setRenameTarget(null);
      await refresh();
    } catch (e) {
      showError(e);
    }
  };

  // ---- BET-414: pinned section + job nesting (pure compute) ----

  // Resolve pinned ids to live (project, window) pairs; drop stale pins.
  const pinnedRows = useMemo(() => {
    const seen = new Set<string>();
    const rows: { project: Project; window: TmuxWindow; pinId: string }[] = [];
    for (const pinId of pinnedWindows) {
      if (seen.has(pinId)) continue;
      seen.add(pinId);
      const r = resolvePin(projects, pinId);
      if (r) rows.push({ ...r, pinId });
    }
    return rows;
  }, [pinnedWindows, projects]);

  // Pinned window ids as a set, for excluding from workspace groups.
  const pinnedIds = useMemo(
    () => new Set(pinnedRows.map((r) => r.pinId)),
    [pinnedRows],
  );

  // Workspaces the box sent a conversation for are drawn as one row each (the Projects list); the others — an older box, or a workspace with none yet —
  // are drawn exactly as before. Both keep the box's order.
  const conversationProjects = useMemo(() => workspaceProjects.filter((p) => workspaceConversation(p) !== null), [workspaceProjects]);
  const legacyProjects = useMemo(() => workspaceProjects.filter((p) => workspaceConversation(p) === null), [workspaceProjects]);

  // Per-project rows, as the box decided them: its session tree when it sent one, else the windows nested by
  // `job.parentWindowIndex` (an older box). Keyed by tmuxSession. Also the nav-key → window-less node lookup.
  // The window open in the main pane keeps its row whatever it is; an empty chat leaves an hour after it was made (the clock ticks the memo).
  const ageTick = useAgeTick();
  const rail = useMemo(() => {
    const groups = new Map<string, RailGroup[]>();
    const workspaces = new Map<string, WorkspaceRows>();
    const virtualTargets = new Map<string, { project: Project; node: SessionTreeNode }>();
    const now = nowMs();
    for (const p of projects) {
      const openWindowIndex = rowsSelectable && p.tmuxSession === activeProjectName ? activeWindowByProject[p.tmuxSession] : null;
      const isPinned = (idx: number) => pinnedIds.has(windowPinId(p.tmuxSession, idx));
      const conv = workspaceConversation(p);
      if (conv) {
        // one row for the workspace (its conversation), its terminals, and at most one transient row; nothing else is drawn under it
        workspaces.set(p.tmuxSession, buildWorkspaceRows(p, conv, isPinned, { openWindowIndex, now }));
        continue;
      }
      const gs = buildRailGroups(p, isPinned, { openWindowIndex, now });
      groups.set(p.tmuxSession, gs);
      for (const g of gs) {
        for (const node of g.root ? [g.root, ...g.kids] : g.kids) {
          if (node.kind === "virtual") virtualTargets.set(virtualNavKey(p.tmuxSession, node), { project: p, node });
        }
      }
    }
    return { groups, workspaces, virtualTargets };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, pinnedIds, rowsSelectable, activeProjectName, activeWindowByProject, ageTick]);

  // Flat nav-order keys for keyboard tree nav (roving tabindex).
  const navKeys = useMemo(() => {
    const keys: string[] = [];
    for (const r of pinnedRows) keys.push(`pin:${r.pinId}`);
    // the Projects list (workspaces with a conversation) is drawn first, then the workspaces drawn as they always were
    for (const p of conversationProjects) {
      keys.push(conversationNavKey(p.tmuxSession));
      const rows = rail.workspaces.get(p.tmuxSession);
      for (const n of [...(rows?.terminals ?? []), ...(rows?.transient ? [rows.transient] : [])]) {
        const k = nodeNavKey(p, n, false);
        if (k) keys.push(k);
      }
    }
    for (const p of legacyProjects) {
      keys.push(`group:${p.tmuxSession}`);
      if (collapsed.has(p.tmuxSession)) continue;
      for (const g of rail.groups.get(p.tmuxSession) ?? []) {
        if (g.root) {
          const k = nodeNavKey(p, g.root, false);
          if (k) keys.push(k);
        }
        for (const kid of g.kids) {
          const k = nodeNavKey(p, kid, true);
          if (k) keys.push(k);
        }
      }
    }
    return keys;
  }, [pinnedRows, conversationProjects, legacyProjects, collapsed, rail]);

  // Opening a window-less row: the box makes (or finds) its window, then we select it. One open per row at a time.
  const openingRef = useRef(new Set<string>());
  const [opening, setOpening] = useState<ReadonlySet<string>>(new Set());
  const openBySession = async (id: string, sid: string | null | undefined): Promise<boolean> => {
    if (!sid || openingRef.current.has(id)) return false;
    openingRef.current.add(id);
    setOpening(new Set(openingRef.current));
    try {
      const res = await window.api.sessionsMaterialize({ sessionId: sid });
      if (!res) throw new Error(OPEN_SESSION_FAILED);
      if (res.ok === false) {
        pushAppToast({ tone: "error", message: res.message });
        return false;
      }
      const find = () => {
        const p = useStore.getState().projects.find((x) => x.tmuxSession === res.project);
        return p && p.windows.some((w) => w.index === res.windowIndex) ? p : null;
      };
      let target = find();
      if (!target) {
        await refresh();
        target = find();
      }
      if (!target) throw new Error(OPEN_SESSION_FAILED);
      return await activateWindow(target, res.windowIndex);
    } catch {
      pushAppToast({ tone: "error", message: OPEN_SESSION_FAILED });
      return false;
    } finally {
      openingRef.current.delete(id);
      setOpening(new Set(openingRef.current));
    }
  };
  const openVirtual = async (proj: Project, node: SessionTreeNode) => {
    await openBySession(virtualNavKey(proj.tmuxSession, node), node.sessionId);
  };

  // A workspace row's press (contract C4): the conversation's window when the box named one, else the box makes (or finds) it. Both outcomes
  // are reported — a window opens, or a toast says why not. `focusComposer` (⌘T) also puts the cursor in its message box.
  const openWorkspaceConversation = async (p: Project, focusComposer = false): Promise<void> => {
    const c = workspaceConversation(p);
    if (!c) return;
    const idx = conversationWindowIndex(p, c);
    const opened = idx != null ? await activateWindow(p, idx) : await openBySession(conversationNavKey(p.tmuxSession), c.sessionId);
    if (opened && focusComposer) window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT, { detail: { sessionId: c.sessionId } }));
  };

  // Reset focus if it falls off the list.
  useEffect(() => {
    if (focusedKey && !navKeys.includes(focusedKey)) setFocusedKey(null);
  }, [navKeys, focusedKey]);

  const focusIndex = focusedKey ? navKeys.indexOf(focusedKey) : -1;

  const moveFocus = (dir: 1 | -1) => {
    if (navKeys.length === 0) return;
    const next =
      focusIndex < 0
        ? dir === 1
          ? 0
          : navKeys.length - 1
        : (focusIndex + dir + navKeys.length) % navKeys.length;
    setFocusedKey(navKeys[next]);
  };

  // Resolve the (project, window) pair backing a `pin:`/`win:`/`job:` nav key
  // — shared by activate/rename/delete below so the three keyboard paths
  // (BET-726 Task 2) don't each re-derive the same lookup.
  const resolveFocusedWindow = (): { project: Project; window: TmuxWindow } | null => {
    if (!focusedKey) return null;
    const [kind, ...rest] = focusedKey.split(":");
    if (kind === "pin") return resolvePin(projects, rest.join(":"));
    if (kind === "win" || kind === "job") {
      const session = rest[0];
      const idx = Number(rest[1]);
      const proj = projects.find((p) => p.tmuxSession === session);
      const win = proj?.windows.find((w) => w.index === idx);
      return proj && win ? { project: proj, window: win } : null;
    }
    return null;
  };

  const activateFocused = () => {
    if (!focusedKey) return;
    if (focusedKey.startsWith("group:")) {
      toggleCollapse(focusedKey.slice("group:".length));
      return;
    }
    if (focusedKey.startsWith("conv:")) {
      const w = projects.find((p) => p.tmuxSession === focusedKey.slice("conv:".length));
      if (w) void openWorkspaceConversation(w);
      return;
    }
    const v = rail.virtualTargets.get(focusedKey);
    if (v) {
      void openVirtual(v.project, v.node);
      return;
    }
    const r = resolveFocusedWindow();
    if (r) void activateWindow(r.project, r.window.index);
  };

  // F2 → the same rename entry point the row's double-click already uses
  // (BET-726 Task 2.1). Project groups and windows are renameable; job rows
  // never were (JobChildRow has no onRename / RenameInput), so they're an
  // explicit no-op here too — `resolveFocusedWindow` resolves a `job:` key
  // to the same live window `win:` would, so without this guard F2 on a job
  // row would set `renameTarget` to that window's index with nothing on
  // screen listening for it (BET-726 review cycle 1 nit).
  const renameFocused = () => {
    if (!focusedKey || focusedKey.startsWith("job:") || focusedKey.startsWith("vrt:")) return;
    if (focusedKey.startsWith("group:") || focusedKey.startsWith("conv:")) {
      const session = focusedKey.slice(focusedKey.indexOf(":") + 1);
      startRename({ kind: "project", old: session }, session);
      return;
    }
    const r = resolveFocusedWindow();
    if (r) {
      startRename(
        { kind: "window", project: r.project.tmuxSession, index: r.window.index, old: r.window.name },
        r.window.name,
      );
    }
  };

  // Delete / ContextMenu → the same confirm the right-click path already
  // opens (BET-726 Task 2.1) — right-click's onContextMenu just calls this
  // same setConfirmDeleteFor shape, so there is no separate "menu" to build
  // for the ContextMenu key either.
  const requestDeleteFocused = () => {
    if (!focusedKey) return;
    if (focusedKey.startsWith("group:") || focusedKey.startsWith("conv:")) {
      setConfirmDeleteFor({ kind: "project", project: focusedKey.slice(focusedKey.indexOf(":") + 1) });
      return;
    }
    if (rail.virtualTargets.has(focusedKey)) {
      showNotice("This session isn't open in a window, so there is nothing to close. Open it first.");
      return;
    }
    const r = resolveFocusedWindow();
    if (r) {
      setConfirmDeleteFor({
        kind: "session",
        project: r.project.tmuxSession,
        index: r.window.index,
        name: r.window.name,
      });
    }
  };

  const onRailKeyDown = (e: React.KeyboardEvent) => {
    // BET-726 review cycle 1, Block (fix-here): the hover-revealed pin /
    // GroupHeader +/X / draft-dismiss buttons became Tab-reachable (Task
    // 2.3, `tabIndex={-1}` removed), but they're still DOM descendants of
    // this tree container — their keydowns were bubbling into this handler
    // with no target check, so Enter/Space fired `activateFocused()` for
    // whatever row `focusedKey` last pointed at (not the button under focus)
    // and Delete/Backspace opened the confirm for that same possibly-
    // unrelated row. Rows are `<div role="treeitem">`, never `<button>`, so
    // bailing out for any button-descendant target leaves the row's own
    // arrow/Enter/F2/Delete handling untouched and lets the button run its
    // own click/keyboard behavior instead of having it hijacked.
    // A workspace row IS a native button on the rail's roving tab stop (`data-nav-row`): it takes the arrow / Home / End / F2 / ⌘⌫ keys like any
    // other row, but Enter and Space are its own click, so they are left to the button.
    const navRow = (e.target as HTMLElement).closest("[data-nav-row]") !== null;
    if (!navRow && (e.target as HTMLElement).closest("button")) return;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        moveFocus(1);
        break;
      case "ArrowUp":
        e.preventDefault();
        moveFocus(-1);
        break;
      case "ArrowRight": {
        if (!focusedKey) break;
        if (focusedKey.startsWith("group:")) {
          const id = focusedKey.slice("group:".length);
          setCollapsed((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }
        break;
      }
      case "ArrowLeft": {
        if (!focusedKey) break;
        if (focusedKey.startsWith("group:")) {
          const id = focusedKey.slice("group:".length);
          setCollapsed((prev) => {
            const next = new Set(prev);
            next.add(id);
            return next;
          });
        }
        break;
      }
      // Space activates alongside Enter (SessionRow is a treeitem, not a
      // <button>, so native Space-click doesn't happen for free).
      case "Enter":
      case " ":
        if (navRow) break;
        e.preventDefault();
        activateFocused();
        break;
      case "F2":
        e.preventDefault();
        renameFocused();
        break;
      // Home / End jump to the first / last rail row (WAI-ARIA Tree View).
      case "Home":
        e.preventDefault();
        if (navKeys.length) setFocusedKey(navKeys[0]);
        break;
      case "End":
        e.preventDefault();
        if (navKeys.length) setFocusedKey(navKeys[navKeys.length - 1]);
        break;
      // Delete / Backspace are destructive — they require a modifier (⌘ or
      // Ctrl) to guard against the most reflexive key on the board (BET-937).
      // Bare Backspace/Delete does nothing at all: no preventDefault, no
      // confirm. A focused RenameInput stops propagation on its own keydown,
      // so this never fires mid-rename.
      case "Delete":
      case "Backspace":
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          requestDeleteFocused();
        }
        break;
      case "ContextMenu":
        e.preventDefault();
        requestDeleteFocused();
        break;
    }
  };

  // ---- ⌘K palette candidates ----
  // Reuses flatSessions(projects) for the base list — no second flattener.
  // Empty query: sorted by recency (recentWindows, most-recently-activated
  // first), falling back to flatSessions order for never-activated windows.
  // Non-empty query: fuzzy match + score sort.
  const paletteCandidates = useMemo(() => flatSessions(projects), [projects]);
  const paletteResults = useMemo(() => {
    const q = paletteQuery.trim();
    if (!q) {
      // Recency ordering: recentWindows is most-recent-first pinId list.
      const recencyRank = new Map<string, number>();
      recentWindows.forEach((id, i) => recencyRank.set(id, i));
      return paletteCandidates
        .map((c) => ({
          ...c,
          score: 1,
          recency: recencyRank.get(`${c.project.tmuxSession}/${c.window.index}`) ?? Infinity,
        }))
        .sort((a, b) => a.recency - b.recency);
    }
    return paletteCandidates
      .map((c) => ({
        ...c,
        score: fuzzySessionScore(q, c.window.name, c.project.tmuxSession),
      }))
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score);
  }, [paletteCandidates, paletteQuery, recentWindows]);

  useEffect(() => {
    if (paletteSel >= paletteResults.length) setPaletteSel(0);
  }, [paletteResults.length, paletteSel]);

  // Row-indexed status lookup helper. A chat window also reads as running while a subagent or background job it
  // started is still working, even after its own turn ended — the box's rollup (`busy`, `subagents`).
  const statusFor = (session: string, idx: number): WindowStatusUI | undefined => {
    const own = status[session]?.[idx];
    const sid = projects
      .find((p) => p.tmuxSession === session)
      ?.windows.find((w) => w.index === idx)?.opencodeSessionId;
    return windowRowStatus(own, sid ? windowStatusBySession[sid] : undefined);
  };

  // A window-less row is halted when the box's rollup or its stopped-conversation record says a provider limit stopped it.
  const isVirtualHalted = (node: SessionTreeNode): boolean =>
    !!node.sessionId && (stoppedConversations.has(node.sessionId) || windowStatusBySession[node.sessionId]?.stopped === true);

  // Title tooltip for a window row: rename hint + job activity (the activity
  // formerly rendered as a second line now lives here, per BET-414 one-line rule).
  const rowTitle = (w: TmuxWindow): string => {
    const parts = ["Double-click to rename"];
    if (isJobRow(jobs, w.opencodeSessionId)) {
      const job = w.opencodeSessionId ? jobs[w.opencodeSessionId] : undefined;
      // The box's progress headline when it sent one (spec 2026-11-14 B6), else the legacy activity line.
      const hint = job ? jobRowHint(job) : null;
      if (hint) parts.push(hint);
    }
    return parts.join(" · ");
  };

  // The live work that started from a chat (a group's `agentWork`), as the "Agent work" line shows it: the plain title (the box's, never a
  // slug), the agent, when it started and on which model — from the job record where there is one, else the session's own status.
  const agentWorkItems = (g: RailGroup): AgentWorkItem[] =>
    g.agentWork.map((node) => {
      const sid = node.sessionId;
      const job = sid && isJobRow(jobs, sid) ? jobs[sid] : undefined;
      const st = sid ? windowStatusBySession[sid] : undefined;
      const given = job?.title?.trim();
      return {
        key: node.key,
        // a job window's name is the branch slug; a window-less row's title is already the box's plain one
        title: given || (job && node.kind === "window" ? "" : node.title?.trim()) || "Untitled task",
        agent: job?.agentName ?? null,
        startedAt: job?.startedAt || job?.createdAt || st?.startedAt || null,
        model: job?.modelUsed ?? job?.model ?? null,
        attention: virtualRowStatus(st)?.attention === true,
      };
    });

  // Open from the Agent work line: a window-less item is made a window by the box (and reports its own failure), a windowed one is selected.
  const openAgentWork = async (p: Project, g: RailGroup, key: string): Promise<void> => {
    const node = g.agentWork.find((n) => n.key === key);
    if (!node) return;
    if (node.kind === "virtual") await openVirtual(p, node);
    else if (node.windowIndex != null) await activateWindow(p, node.windowIndex);
  };

  // The `3/7` steps chip of a job row (plain text; absent without steps or on an older box).
  const jobChip = (sessionId: string | null | undefined): string | null =>
    sessionId && isJobRow(jobs, sessionId) ? stepsChip(jobs[sessionId].view) : null;

  // Manta's one conversation (live feedback, phase 3): carried on the agents' workspace entry with `kind: "manta"`. Without it, Manta's row is today's.
  const agentsWorkspace = projects.find((p) => p.tmuxSession === AGENTS_TMUX_SESSION);
  const mantaConv = agentsWorkspace ? workspaceConversation(agentsWorkspace) : null;
  const mantaConversationRow: MantaConversationRow | undefined =
    agentsWorkspace && mantaConv?.kind === "manta"
      ? {
          dot: conversationDotFor(mantaConv.dot),
          selected: activeProjectName === AGENTS_TMUX_SESSION && rowsSelectable && isConversationOpen(agentsWorkspace, mantaConv, activeWindowByProject[AGENTS_TMUX_SESSION]),
          opening: opening.has(conversationNavKey(AGENTS_TMUX_SESSION)),
          onOpen: () => void openWorkspaceConversation(agentsWorkspace),
        }
      : undefined;

  const renderRootRow = (p: Project, node: SessionTreeNode) => {
    const isProjectActive = activeProjectName === p.tmuxSession;
    const activeWinIdx = activeWindowByProject[p.tmuxSession];
    if (node.kind === "virtual") {
      const navKey = virtualNavKey(p.tmuxSession, node);
      return (
        <VirtualRow
          node={node}
          child={false}
          lastChild={false}
          status={virtualRowStatus(node.sessionId ? windowStatusBySession[node.sessionId] : undefined)}
          halted={isVirtualHalted(node)}
          opening={opening.has(navKey)}
          focused={focusedKey === navKey}
          onOpen={() => void openVirtual(p, node)}
        />
      );
    }
    const w = node.windowIndex == null ? undefined : p.windows.find((x) => x.index === node.windowIndex);
    if (!w) return null;
    return (
      <WindowRow
        project={p}
        window={w}
        isActive={rowsSelectable && isProjectActive && activeWinIdx === w.index}
        status={statusFor(p.tmuxSession, w.index)}
        pinned={pinnedIds.has(windowPinId(p.tmuxSession, w.index))}
        halted={w.opencodeSessionId ? stoppedConversations.has(w.opencodeSessionId) : false}
        focused={focusedKey === `win:${p.tmuxSession}:${w.index}`}
        onActivate={() => activateWindow(p, w.index)}
        onTogglePin={() => void togglePin(windowPinId(p.tmuxSession, w.index))}
        onClose={() =>
          setConfirmDeleteFor({
            kind: "session",
            project: p.tmuxSession,
            index: w.index,
            name: w.name,
          })
        }
        onRename={() =>
          startRename(
            {
              kind: "window",
              project: p.tmuxSession,
              index: w.index,
              old: w.name,
            },
            w.name,
          )
        }
        renameTarget={renameTarget}
        renameValue={renameValue}
        setRenameValue={setRenameValue}
        commitRename={commitRename}
        cancelRename={() => setRenameTarget(null)}
        title={rowTitle(w)}
        chip={jobChip(w.opencodeSessionId)}
      />
    );
  };

  // The provider-limit pill: in the work-modes shell it sits above the rail.
  const resumePill =
    unarmedStoppedCountVal > 0 ? (
      <button
        type="button"
        className="p-0 border-0 bg-transparent cursor-pointer"
        onClick={onOpenResumeModal}
        title={`${unarmedStoppedCountVal} conversation${unarmedStoppedCountVal === 1 ? "" : "s"} stopped by a provider limit`}
      >
        <Pill tone="warn" size="meta" border icon={<CirclePause size={13} />}>
          {unarmedStoppedCountVal}
        </Pill>
      </button>
    ) : null;

  return (
    <aside
      data-testid="sidebar"
      className="w-64 shrink-0 border-r border-border bg-bg-elev flex flex-col transition-[margin] duration-[var(--motion-slow)] ease-[var(--ease-out)]"
      style={{ marginLeft: hidden ? -SIDEBAR_WIDTH_PX : 0 }}
      aria-hidden={hidden || undefined}
      {...(hidden ? ({ inert: "" } as Record<string, string>) : {})}
    >
      {/* Top drag strip. On macOS this is dead space the traffic-lights
          overlay (top-left, over the sidebar) — keep it. On Windows the
          caption buttons are top-right (over the main area), so the sidebar's
          top-left corner is free: drop the empty strip and let the Workspace
          header below sit flush against the top edge instead. The header row
          becomes the drag region there so the frameless window still moves. */}
      {IS_WINDOWS ? null : <div className="titlebar-drag h-12 shrink-0" />}
      {wmRail ? (
        <>
          {resumePill && <div className="px-3 pb-2">{resumePill}</div>}
          {wmRail}
        </>
      ) : (
      <>
      <div
        className={
          "pr-3 pb-2 flex items-center justify-between" +
          (IS_WINDOWS ? " titlebar-drag" : "")
        }
        // Right-to-left Windows puts the caption buttons on the LEFT of the window,
        // over this header; `--titlebar-inset-left` is their width (0 everywhere else).
        style={{ paddingLeft: "max(var(--sp-3), var(--titlebar-inset-left, 0px))" }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="text-meta font-semibold uppercase tracking-wider text-text-muted">
            Workspace
          </h2>
          {backgroundSyncing && (
            <span
              className="flex items-center gap-2 text-label text-text-faint"
              title="Syncing session state…"
            >
              <span
                className="h-3 w-3 rounded-full border-2 border-text-faint border-t-transparent animate-spin"
                aria-hidden
              />
              Syncing…
            </span>
          )}
        </div>
        <div
          className={
            "flex items-center gap-1" + (IS_WINDOWS ? " titlebar-no-drag" : "")
          }
        >
          {resumePill}
          <SidebarToggleButton hidden={hidden} />
          <IconButton
            icon={<Search />}
            label="Search sessions"
            title={`Search sessions (${MOD_KEY}K)`}
            onClick={() => setPaletteOpen(true)}
          />
        </div>
      </div>

      <div
        className="relative flex-1 overflow-y-auto px-2 pb-2 outline-none"
        role="tree"
        aria-label="Sessions"
        tabIndex={-1}
        data-density="comfortable"
        onKeyDown={onRailKeyDown}
        {...railGlide.containerProps}
      >
        {railGlide.glide}
        <div className="px-1 pb-1">
          <button
            type="button"
            onClick={onOpenRoutines}
            className={`manta-routines-nav relative flex w-full items-center gap-2 rounded-md px-2 py-2 text-sm font-medium text-text hover:bg-fill-hover ${routinesOpen ? ROW_SELECTED : ""}`}
            title="Routines — scheduled work"
            aria-label="Open Routines"
          >
            <CalendarClock size={14} className={routinesOpen ? "text-accent-tx" : "text-text-faint"} aria-hidden />
            <span className="flex-1 text-left">Routines</span>
            {routinesBadge.needsYou > 0 && (
              <span
                className="rounded-full bg-danger px-1 text-[11px] font-semibold leading-5 text-white"
                aria-label={`${routinesBadge.needsYou} need you`}
              >
                {routinesBadge.needsYou}
              </span>
            )}
            {routinesBadge.unread > 0 && (
              <span
                className="rounded-full bg-accent-solid px-1 text-[11px] font-semibold leading-5 text-on-accent"
                aria-label={`${routinesBadge.unread} unread ${routinesBadge.unread === 1 ? "report" : "reports"}`}
              >
                {routinesBadge.unread}
              </span>
            )}
          </button>
        </div>
        <AgentsSection
          view={agentsView}
          needs={needsBadge}
          fleetCount={fleetCount}
          onOpenView={onOpenAgents}
          // the box sent Manta's one conversation: its row opens it (no list, no "New conversation")
          mantaConversation={mantaConversationRow}
          // an older box can't list conversations: Manta's row opens its profile, as every agent row does
          conversations={
            conversationsRead.unsupported
              ? undefined
              : {
                  list: conversationsRead.data,
                  statusOf: conversationStatus,
                  selectedId: selectedConversationId,
                  busySlug: busyAgent,
                  onOpen: (slug, sessionId) => void runConversationAction(slug, "open that conversation", () => openConversation(slug, sessionId)),
                  onNew: (slug) => void runConversationAction(slug, "start a new conversation", () => newConversation(slug)),
                }
          }
        />
        <RailCreateRow label="New workspace" shortcut={`${MOD_KEY}N`} onClick={onNewProject} />
        {/* New-session drafts whose mode is "new-project" live directly beneath
            the New workspace row that created them — they belong to no project.
            Project-scoped drafts ({ projectName }) render inside their project's
            window list below instead (see the projects.map below). A draft is a
            bare "new session" until it commits; clicking one makes it the active
            view (renders the composer); the X abandons it (dismisses, prompt not
            yet sent). */}
        {drafts.filter((d) => d.mode === "new-project").length > 0 && (
          <div className="mb-3 space-y-px">
            {drafts
              .filter((d) => d.mode === "new-project")
              .map((d) => (
                <DraftRow
                  key={d.id}
                  draft={d}
                  isActive={activeDraftId === d.id}
                  onActivate={() => setActiveDraft(d.id)}
                  onDismiss={() => dismissDraft(d.id)}
                />
              ))}
          </div>
        )}

        {workspaceProjects.length === 0 && (
          <div className="px-2 py-3 text-meta text-text-faint">
            No projects yet. Click + or press {MOD_KEY}N.
          </div>
        )}

        {/* Pinned section — above the workspace groups. */}
        {pinnedRows.length > 0 && (
          <div className="mb-3">
            <div className="px-1 py-1 text-micro font-semibold uppercase tracking-wider text-text-quiet">
              Pinned
            </div>
            <div className="space-y-px">
              {pinnedRows.map((r) => (
                <WindowRow
                  key={`pin:${r.pinId}`}
                  project={r.project}
                  window={r.window}
                  isActive={
                    rowsSelectable &&
                    activeProjectName === r.project.tmuxSession &&
                    activeWindowByProject[r.project.tmuxSession] === r.window.index
                  }
                  status={statusFor(r.project.tmuxSession, r.window.index)}
                  pinned
                  halted={r.window.opencodeSessionId ? stoppedConversations.has(r.window.opencodeSessionId) : false}
                  focused={focusedKey === `pin:${r.pinId}`}
                  onActivate={() => activateWindow(r.project, r.window.index)}
                  onTogglePin={() => void togglePin(r.pinId)}
                  onClose={() =>
                    setConfirmDeleteFor({
                      kind: "session",
                      project: r.project.tmuxSession,
                      index: r.window.index,
                      name: r.window.name,
                    })
                  }
                  onRename={() =>
                    startRename(
                      {
                        kind: "window",
                        project: r.project.tmuxSession,
                        index: r.window.index,
                        old: r.window.name,
                      },
                      r.window.name,
                    )
                  }
                  renameTarget={renameTarget}
                  renameValue={renameValue}
                  setRenameValue={setRenameValue}
                  commitRename={commitRename}
                  cancelRename={() => setRenameTarget(null)}
                  title={rowTitle(r.window)}
                  chip={jobChip(r.window.opencodeSessionId)}
                />
              ))}
            </div>
          </div>
        )}

        {conversationProjects.length > 0 && (
          <div data-testid="projects-list">
            <h3 className="m-0 px-1 pb-1 pt-3 text-micro font-semibold uppercase tracking-wider text-text-quiet">Projects</h3>
            {conversationProjects.map((p) => {
              const conv = workspaceConversation(p)!;
              const rows = rail.workspaces.get(p.tmuxSession);
              const isActiveWorkspace = rowsSelectable && activeProjectName === p.tmuxSession;
              const dot = conversationDotFor(conv.dot);
              const navKey = conversationNavKey(p.tmuxSession);
              const isRenaming = renameTarget?.kind === "project" && renameTarget.old === p.tmuxSession;
              // A project-scoped draft (only "New agent" makes one now) stays reachable under the row it will open in.
              const projectDrafts = drafts.filter((d) => d.mode !== "new-project" && d.mode.projectName === p.tmuxSession);
              return (
                <div key={p.tmuxSession} className="mb-1">
                  <WorkspaceRow
                    name={p.tmuxSession}
                    dot={dot.variant}
                    dotTitle={dot.title}
                    selected={isActiveWorkspace && isConversationOpen(p, conv, activeWindowByProject[p.tmuxSession])}
                    focused={focusedKey === navKey}
                    opening={opening.has(navKey)}
                    renameInput={
                      isRenaming ? (
                        <RenameInput value={renameValue} onChange={setRenameValue} onCommit={commitRename} onCancel={() => setRenameTarget(null)} size="window" />
                      ) : null
                    }
                    onOpen={() => void openWorkspaceConversation(p)}
                    onRename={() => startRename({ kind: "project", old: p.tmuxSession }, p.tmuxSession)}
                    onClose={() => setConfirmDeleteFor({ kind: "project", project: p.tmuxSession })}
                  />
                  {((rows?.terminals.length ?? 0) > 0 || rows?.transient || projectDrafts.length > 0) && (
                    <div className="pl-2 space-y-px mt-px">
                      {rows?.terminals.map((n) => (
                        <div key={n.key}>{renderRootRow(p, n)}</div>
                      ))}
                      {rows?.transient && <div key={rows.transient.key}>{renderRootRow(p, rows.transient)}</div>}
                      {projectDrafts.map((d) => (
                        <DraftRow key={d.id} draft={d} isActive={activeDraftId === d.id} onActivate={() => setActiveDraft(d.id)} onDismiss={() => dismissDraft(d.id)} />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {legacyProjects.map((p) => {
          const isCollapsed = collapsed.has(p.tmuxSession);
          const activeWinIdx = activeWindowByProject[p.tmuxSession];
          const isProjectActive = activeProjectName === p.tmuxSession;
          // Project-scoped drafts render as the LAST child of this project's
          // window list, and replace its "New session" create row (never stack
          // with it). A project may hold more than one draft; render them all
          // and still suppress the create row.
          const projectDrafts = drafts.filter(
            (d) => d.mode !== "new-project" && d.mode.projectName === p.tmuxSession,
          );
          const railGroups = rail.groups.get(p.tmuxSession) ?? [];
          // One indented row for a node: a window row (as before), or a window-less row the user opens on click.
          const renderKid = (node: SessionTreeNode, lastChild: boolean) => {
            if (node.kind === "virtual") {
              const navKey = virtualNavKey(p.tmuxSession, node);
              return (
                <VirtualRow
                  key={navKey}
                  node={node}
                  child
                  lastChild={lastChild}
                  status={virtualRowStatus(node.sessionId ? windowStatusBySession[node.sessionId] : undefined)}
                  halted={isVirtualHalted(node)}
                  opening={opening.has(navKey)}
                  focused={focusedKey === navKey}
                  onOpen={() => void openVirtual(p, node)}
                  chip={jobChip(node.sessionId)}
                  hint={node.sessionId && isJobRow(jobs, node.sessionId) ? jobRowHint(jobs[node.sessionId]) : null}
                />
              );
            }
            const childWin = node.windowIndex == null ? undefined : p.windows.find((x) => x.index === node.windowIndex);
            if (!childWin) return null;
            const childIdx = childWin.index;
            return (
              <JobChildRow
                key={`job:${p.tmuxSession}:${childIdx}`}
                window={childWin}
                isActive={rowsSelectable && isProjectActive && activeWinIdx === childIdx}
                status={statusFor(p.tmuxSession, childIdx)}
                focused={focusedKey === `job:${p.tmuxSession}:${childIdx}`}
                lastChild={lastChild}
                onActivate={() => activateWindow(p, childIdx)}
                onClose={() =>
                  setConfirmDeleteFor({
                    kind: "session",
                    project: p.tmuxSession,
                    index: childIdx,
                    name: childWin.name,
                  })
                }
                title={rowTitle(childWin)}
                chip={jobChip(childWin.opencodeSessionId)}
              />
            );
          };
          const renderRoot = (node: SessionTreeNode) => renderRootRow(p, node);
          return (
            <div key={p.tmuxSession} className="mb-4">
              <GroupHeader
                project={p}
                isCollapsed={isCollapsed}
                isProjectActive={isProjectActive}
                focused={focusedKey === `group:${p.tmuxSession}`}
                onToggle={() => toggleCollapse(p.tmuxSession)}
                onClose={() => setConfirmDeleteFor({ kind: "project", project: p.tmuxSession })}
                renameTarget={renameTarget}
                renameValue={renameValue}
                setRenameValue={setRenameValue}
                commitRename={commitRename}
                cancelRename={() => setRenameTarget(null)}
                startRename={() =>
                  startRename({ kind: "project", old: p.tmuxSession }, p.tmuxSession)
                }
              />

              {!isCollapsed && (
                <div className="pl-2 space-y-px mt-px">
                  {railGroups.map((g) => {
                    const workKey = `${p.tmuxSession}:${g.key}`;
                    return (
                      <div key={g.key}>
                        {g.root ? renderRoot(g.root) : null}
                        {g.kids.map((kid, i) => renderKid(kid, i === g.kids.length - 1))}
                        <AgentWorkLine
                          items={agentWorkItems(g)}
                          open={agentWorkOpen.has(workKey)}
                          onToggle={(open) =>
                            setAgentWorkOpen((prev) => {
                              const next = new Set(prev);
                              if (open) next.add(workKey);
                              else next.delete(workKey);
                              return next;
                            })
                          }
                          isOpening={(key) => {
                            const node = g.agentWork.find((n) => n.key === key);
                            return node?.kind === "virtual" && opening.has(virtualNavKey(p.tmuxSession, node));
                          }}
                          onOpenItem={(key) => openAgentWork(p, g, key)}
                        />
                      </div>
                    );
                  })}

                  {projectDrafts.length > 0 ? (
                    projectDrafts.map((d) => (
                      <DraftRow
                        key={d.id}
                        draft={d}
                        isActive={activeDraftId === d.id}
                        onActivate={() => setActiveDraft(d.id)}
                        onDismiss={() => dismissDraft(d.id)}
                      />
                    ))
                  ) : (
                    <RailCreateRow
                      label="New session"
                      shortcut={`${MOD_KEY}T`}
                      onClick={() => onNewSessionInProject(p.tmuxSession)}
                    />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-auto p-2 border-t border-border">
        <button
          onClick={onOpenSettings}
          className="w-full text-left px-2 py-1 text-meta text-text-muted hover:text-text flex items-center gap-2"
        >
          {/* Update-available dot (BET-416 §E): "Update available" is no
              longer a full-width bar; a downloaded desktop auto-update is
              signalled by a small --accent dot on the Settings entry, with
              the details in Settings → General → About. The bar is reserved
              for blocking states only. */}
          {updateAvailable && (
            <span
              className="inline-block w-1.5 h-1.5 rounded-full shrink-0 bg-accent"
              title="An update is ready to install — see Settings → General → About"
              aria-label="Update available"
            />
          )}
          <span className="flex-1">Settings…</span>
        </button>
      </div>
      </>
      )}

      {paletteOpen && (
        <CommandPalette
          query={paletteQuery}
          setQuery={(v) => {
            setPaletteQuery(v);
            setPaletteSel(0);
          }}
          results={paletteResults}
          sel={paletteSel}
          setSel={setPaletteSel}
          onClose={() => setPaletteOpen(false)}
          onActivate={(proj, idx) => {
            void activateWindow(proj, idx);
          }}
          onOpenInbox={() => {
            setPaletteOpen(false);
            setInboxOpen(true);
          }}
        />
      )}

      {inboxOpen && <InboxPalette onClose={() => setInboxOpen(false)} />}

      {/*
        Destructive-confirm surfaces (BET-935). Both sit at the Sidebar root,
        as siblings of the palettes and OUTSIDE the scroll container, so no row
        ever shifts when one opens. D1 is the two-way ConfirmModal (session /
        project close); D2 is the three-way dirty-worktree modal built on the
        raw Modal primitive (ConfirmModal renders exactly Cancel + one confirm,
        and the dirty case has three outcomes).
      */}
      {(() => {
        const c = confirmDeleteFor;
        if (!c || c.kind === "worktree-dirty") {
          // Keep the modal MOUNTED with open={false} so its exit animation plays.
          return (
            <ConfirmModal
              open={false}
              title=""
              body=""
              confirmLabel=""
              onConfirm={() => {}}
              onCancel={() => setConfirmDeleteFor(null)}
            />
          );
        }
        // The words are the box's; until they arrive the dialog says it is checking (never a half-worded confirm).
        const copy = closeCopy;
        if (!copy) {
          // The box's words are still on their way: show the dialog now, with the confirm held back.
          return (
            <ConfirmModal
              open
              title="Checking…"
              body="Asking your server what closing this will do."
              confirmLabel="Close"
              confirmDisabled
              onConfirm={() => {}}
              onCancel={() => setConfirmDeleteFor(null)}
            />
          );
        }
        return (
          <ConfirmModal
            open
            title={copy.title}
            body={copy.body}
            confirmLabel={copy.confirmLabel}
            onConfirm={() => {
              if (c.kind === "session") void runClose({ project: c.project, index: c.index, name: c.name, expect: c.expect });
              else void runClose({ project: c.project });
            }}
            onCancel={() => setConfirmDeleteFor(null)}
          />
        );
      })()}

      <Modal
        size="sm"
        open={confirmDeleteFor?.kind === "worktree-dirty"}
        onDismiss={() => setConfirmDeleteFor(null)}
        label="Uncommitted changes in this worktree"
      >
        <div className="space-y-4">
          <h3 className="text-title font-semibold">
            {confirmDeleteFor?.kind === "worktree-dirty" ? confirmDeleteFor.ask.title : ""}
          </h3>
          <div className="text-body text-text-faint break-all">
            {confirmDeleteFor?.kind === "worktree-dirty" ? confirmDeleteFor.ask.body : ""}
          </div>
          <div className="flex justify-end gap-2">
            <Button tone="ghost" onClick={() => setConfirmDeleteFor(null)}>
              Cancel
            </Button>
            <Button
              tone="default"
              onClick={() => {
                if (confirmDeleteFor?.kind === "worktree-dirty") {
                  void runClose({ ...confirmDeleteFor, expect: { ...confirmDeleteFor.expect, worktreePath: confirmDeleteFor.ask.path } }, "keep");
                }
              }}
            >
              {confirmDeleteFor?.kind === "worktree-dirty" ? confirmDeleteFor.ask.keepLabel : ""}
            </Button>
            <Button
              tone="danger"
              onClick={() => {
                if (confirmDeleteFor?.kind === "worktree-dirty") {
                  // The box force-removes only the path that was SHOWN.
                  void runClose({ ...confirmDeleteFor, expect: { ...confirmDeleteFor.expect, worktreePath: confirmDeleteFor.ask.path } }, "remove");
                }
              }}
            >
              {confirmDeleteFor?.kind === "worktree-dirty" ? confirmDeleteFor.ask.removeLabel : ""}
            </Button>
          </div>
        </div>
      </Modal>
    </aside>
  );
});

// ---- BET-414 row primitives ----

// Age text + staleness for the SessionRow age slot. Fresh ages render
// visible; a stale age is `visibility:hidden` at rest and SessionRow reveals
// it on hover, so the reserved 20px slot never shifts the row. The slot chrome
// (mono / tabular / right / min-width) lives in SessionRow — this hook only
// produces the content.
function useAge(status: WindowStatusUI | undefined): { text: string | undefined; stale: boolean } {
  const cacheTtl = useStore((s) => s.cacheTtl);
  // Subscribe to the shared ticker so the label advances on its own (1m → 2m)
  // instead of only when an unrelated event happens to re-render the sidebar.
  // Called BEFORE the early return below — hook order must not depend on
  // whether this row currently has an age to show.
  useAgeTick();
  const last = status?.lastMessageAt;
  const showAge = last != null && !status?.running && !status?.attention;
  if (!showAge) return { text: undefined, stale: false };
  const now = nowMs();
  // Never chosen: a conversation's cache lives 1 hour (background work's 5 minutes), and a sidebar row is a conversation.
  const ttl = selectCacheTtlMs(cacheTtl ?? "1h");
  const stale = classifyCacheAge(last, now, ttl) === "stale";
  return { text: formatAge(now - last), stale };
}

// Permanently 18px pin slot. Empty at rest; on row hover reveals an outline
// Pin (unpinned) or filled Pin (pinned). Brightens to --accent-tx on hover of
// the pin itself. Clicking toggles the pin via configUpdate.
function PinSlot({
  pinned,
  onToggle,
}: {
  pinned: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className="w-[18px] h-[18px] flex items-center justify-center shrink-0 text-text-faint opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-[var(--accent-tx)] transition-colors"
      title={pinned ? "Unpin" : "Pin"}
      aria-label={pinned ? "Unpin" : "Pin"}
    >
      <Pin size={12} className={pinned ? "fill-current" : ""} aria-hidden="true" />
    </button>
  );
}

// One composed session row: the SessionRow primitive PLUS the session delete
// affordance. Right-clicking a row requests the delete confirm (BET-935 routes
// the confirm into the shared root modal rather than rendering it inline
// below the row). Both the top-level window rows and the nested job rows
// render through this, so the delete-on-context-menu handler lives in exactly
// ONE place — without it the SessionRow migration would reintroduce the
// 17-line clone between WindowRow/JobChildRow that BET-536 is supposed to
// remove.
function DeletableSessionRow({
  row,
  onRequestDelete,
}: {
  /** The SessionRow element; its onContextMenu is overridden to request the delete. */
  row: ReactElement;
  onRequestDelete: () => void;
}) {
  return (
    <div>
      {cloneElement(row, {
        onContextMenu: (e: React.MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          onRequestDelete();
        },
      })}
    </div>
  );
}

// The four-slot session row: [status dot] [name] [pin slot] [timer]. One line,
// nothing else. The close (X) is a hover-revealed overlay in the trailing
// timer slot so the at-rest layout is exactly four slots and hover shifts
// nothing. Rename via double-click on the name.
function WindowRow({
  project,
  window: w,
  isActive,
  status,
  pinned,
  focused,
  halted,
  onActivate,
  onTogglePin,
  onClose,
  onRename,
  renameTarget,
  renameValue,
  setRenameValue,
  commitRename,
  cancelRename,
  title,
  chip,
}: {
  project: Project;
  window: TmuxWindow;
  isActive: boolean;
  status: WindowStatusUI | undefined;
  pinned: boolean;
  focused: boolean;
  /** BET-1049: this conversation is in the box's stopped-by-provider-limit
   *  record. The marker is suppressed when a pending question/permission
   *  blocks the row (precedence — see shouldShowStoppedMarker). */
  halted?: boolean;
  onActivate: () => void;
  onTogglePin: () => void;
  onClose: () => void;
  onRename: () => void;
  renameTarget:
    | { kind: "project"; old: string }
    | { kind: "window"; project: string; index: number; old: string }
    | null;
  renameValue: string;
  setRenameValue: (v: string) => void;
  commitRename: () => void;
  cancelRename: () => void;
  title: string;
  /** A job window's `3/7` steps chip, when the box reports steps. */
  chip?: string | null;
}) {
  const isRenaming =
    renameTarget?.kind === "window" &&
    renameTarget.project === project.tmuxSession &&
    renameTarget.index === w.index;
  const dot = dotFor(status);
  // A pending question/permission (the "att" dot) outranks the stopped
  // marker — it blocks on the user now; a stopped conversation waits on a clock.
  const showHalted = shouldShowStoppedMarker(!!halted, dot.variant === "att");
  const age = useAge(status);
  return (
    <DeletableSessionRow
      row={
        <RailSessionRow
          status={showHalted ? "halted" : dot.variant}
          statusTitle={showHalted ? "Stopped by a provider limit" : dot.title}
          selected={isActive}
          name={
            isRenaming ? (
              <RenameInput
                value={renameValue}
                onChange={setRenameValue}
                onCommit={commitRename}
                onCancel={cancelRename}
                size="window"
              />
            ) : (
              <span
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onRename();
                }}
              >
                {w.name}
              </span>
            )
          }
          marquee={!isRenaming}
          age={age.text}
          ageStale={age.stale}
          trailing={
            <>
              {chip && <JobStepsChip text={chip} />}
              <PinSlot pinned={pinned} onToggle={onTogglePin} />
            </>
          }
          title={title}
          tabIndex={focused ? 0 : -1}
          ariaSelected={isActive}
          onClick={onActivate}
        />
      }
      onRequestDelete={onClose}
    />
  );
}

// A nested job child row: same four slots, indented 26px, with a 1px border
// tree connector. Only running jobs (or the currently-viewed terminal job)
// reach this component — the parent filters the rest.
function JobChildRow({
  window: w,
  isActive,
  status,
  focused,
  lastChild,
  onActivate,
  onClose,
  title,
  chip,
}: {
  window: TmuxWindow;
  isActive: boolean;
  status: WindowStatusUI | undefined;
  focused: boolean;
  lastChild: boolean;
  onActivate: () => void;
  onClose: () => void;
  title: string;
  /** The job's `3/7` steps chip, when the box reports steps. */
  chip?: string | null;
}) {
  const dot = dotFor(status);
  const age = useAge(status);
  return (
    <DeletableSessionRow
      row={
        <RailSessionRow
          status={dot.variant}
          statusTitle={dot.title}
          selected={isActive}
          child
          lastChild={lastChild}
          name={w.name}
          marquee
          age={age.text}
          ageStale={age.stale}
          trailing={chip ? <JobStepsChip text={chip} /> : undefined}
          title={title}
          ariaLevel={2}
          tabIndex={focused ? 0 : -1}
          ariaSelected={isActive}
          onClick={onActivate}
        />
      }
      onRequestDelete={onClose}
    />
  );
}

// A job row's `3/7` steps chip (spec 2026-11-14 B6): plain mono text in the trailing slot, never shrinks.
function JobStepsChip({ text }: { text: string }) {
  return (
    <span
      className="shrink-0 font-mono text-[11px] leading-none tabular-nums text-text-quiet"
      title="Steps done / total"
      data-testid="job-steps-chip"
    >
      {text}
    </span>
  );
}

// A shown session with no tmux window (a running subagent, a job child, a driven-from-outside root). It has no
// window to close, rename or pin: the one action is opening it, which makes its window on the box and selects it.
// Same four slots as a window row; the dot comes from the box's per-session rollup.
function VirtualRow({
  node,
  child,
  lastChild,
  status,
  halted,
  opening,
  focused,
  onOpen,
  chip,
  hint,
}: {
  node: SessionTreeNode;
  child: boolean;
  lastChild: boolean;
  status: WindowStatusUI | undefined;
  halted: boolean;
  /** The box is making this row's window — a second click is ignored until it answers. */
  opening: boolean;
  focused: boolean;
  onOpen: () => void;
  /** A job row's `3/7` steps chip. */
  chip?: string | null;
  /** A job row's progress headline (tooltip). */
  hint?: string | null;
}) {
  const dot = dotFor(status);
  const showHalted = shouldShowStoppedMarker(halted, dot.variant === "att");
  return (
    <div aria-busy={opening || undefined} className={opening ? "opacity-60" : undefined}>
      <RailSessionRow
        status={showHalted ? "halted" : dot.variant}
        statusTitle={showHalted ? "Stopped by a provider limit" : dot.title}
        child={child}
        lastChild={lastChild}
        name={node.title.trim() || "Untitled session"}
        marquee
        trailing={
          node.outside || chip ? (
            <>
              {chip && <JobStepsChip text={chip} />}
              {node.outside && (
                <span
                  className="shrink-0 inline-flex items-center text-text-quiet"
                  title={OUTSIDE_TITLE}
                  aria-label={OUTSIDE_LABEL}
                  role="img"
                  data-testid="session-outside-mark"
                >
                  <Radar size={12} aria-hidden="true" />
                </span>
              )}
            </>
          ) : undefined
        }
        title={
          opening
            ? "Opening…"
            : `Not open in a window — click to open${hint ? ` · ${hint}` : ""}${node.outside ? ` · ${OUTSIDE_TITLE}` : ""}`
        }
        ariaLevel={child ? 2 : undefined}
        ariaDisabled={opening}
        tabIndex={focused ? 0 : -1}
        ariaSelected={false}
        onClick={opening ? undefined : onOpen}
      />
    </div>
  );
}

// A full-width "create" row. Box metrics are copied from SessionRow's ROW_BASE
// token-for-token so it sits flush in the rail; the 7px lead slot matches the
// status dot's footprint, which is what aligns the label with session names.
// Must render inside the rail's [data-density] ancestor to resolve --row-*.
function RailCreateRow({
  label,
  shortcut,
  onClick,
}: {
  label: string;
  shortcut: string;
  onClick: () => void;
}) {
  return (
    <button
      data-rail-row=""
      onClick={onClick}
      title={`${label} (${shortcut})`}
      className="group relative z-[1] flex w-full items-center gap-2 rounded-md mb-1 min-h-[var(--row-h)] px-[var(--row-px)] py-[var(--row-py)] text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1"
    >
      <span className="flex w-[7px] shrink-0 items-center justify-center text-text-faint group-hover:text-text">
        <Plus size={11} aria-hidden="true" />
      </span>
      <span className="flex-1 min-w-0 truncate text-label font-medium text-text-faint group-hover:text-text">
        {label}
      </span>
      <span className="shrink-0 min-w-[20px] text-right font-mono tabular-nums text-micro text-text-quiet">
        {shortcut}
      </span>
    </button>
  );
}

// A rail row for an in-memory new-session DRAFT. One component reused at both
// nest sites: at the top of the rail for a new-project draft (directly beneath
// "New workspace"), and as the last row of a project's window list for a
// project-scoped draft (where it replaces the "New session" create row). It is
// a RailSessionRow with an italic name and a trailing dismiss ✕.
function DraftRow({
  draft,
  isActive,
  onActivate,
  onDismiss,
}: {
  draft: NewSessionDraft;
  isActive: boolean;
  onActivate: () => void;
  onDismiss: () => void;
}) {
  const target =
    draft.mode === "new-project"
      ? "will create a new project"
      : `will open in "${draft.mode.projectName}"`;
  const hint = draft.input.trim()
    ? `"${draft.input.trim().slice(0, 40)}" · ${target}`
    : target;
  return (
    <RailSessionRow
      // A draft is never running/blocking — the at-rest "default" dot keeps
      // the row chrome identical to a resting session.
      status="default"
      selected={isActive}
      name={<span className="italic">new session</span>}
      title={`New session — ${hint}`}
      ariaSelected={isActive}
      onClick={onActivate}
      trailing={
        <button
          onClick={(e) => {
            e.stopPropagation();
            onDismiss();
          }}
          className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-text-faint hover:text-danger leading-none inline-flex items-center"
          aria-label="Discard this new session"
          title="Discard this new session"
        >
          <X size={13} aria-hidden="true" />
        </button>
      }
    />
  );
}

// Workspace group header: chevron + name + collapse state. No colour dot, no
// count. Project-level close (X) is a hover action on the header (NOT a session
// row, so the four-slot rule doesn't apply).
function GroupHeader({
  project: p,
  isCollapsed,
  isProjectActive,
  focused,
  onToggle,
  onClose,
  renameTarget,
  renameValue,
  setRenameValue,
  commitRename,
  cancelRename,
  startRename,
}: {
  project: Project;
  isCollapsed: boolean;
  isProjectActive: boolean;
  focused: boolean;
  onToggle: () => void;
  onClose: () => void;
  renameTarget:
    | { kind: "project"; old: string }
    | { kind: "window"; project: string; index: number; old: string }
    | null;
  renameValue: string;
  setRenameValue: (v: string) => void;
  commitRename: () => void;
  cancelRename: () => void;
  startRename: () => void;
}) {
  const isRenaming = renameTarget?.kind === "project" && renameTarget.old === p.tmuxSession;
  return (
    <div
      role="treeitem"
      aria-expanded={!isCollapsed}
      tabIndex={focused ? 0 : -1}
      className="group flex items-center gap-1 px-1 py-1 rounded-xs text-micro font-semibold uppercase text-text-muted hover:text-text cursor-pointer select-none outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1"
      onClick={onToggle}
    >
      <span className="w-3 flex items-center justify-center text-text-quiet">
        {isCollapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
      </span>
      {isRenaming ? (
        <RenameInput
          value={renameValue}
          onChange={setRenameValue}
          onCommit={commitRename}
          onCancel={cancelRename}
          size="project"
        />
      ) : (
        <span
          className={`flex-1 truncate font-semibold ${isProjectActive ? "text-text" : ""}`}
          onDoubleClick={(e) => {
            e.stopPropagation();
            startRename();
          }}
          title="Double-click to rename"
        >
          {p.tmuxSession}
        </span>
      )}
      <span
        className="opacity-0 group-hover:opacity-100 focus-within:opacity-100"
        onClick={(e) => e.stopPropagation()}
      >
        <IconButton icon={<X />} label="Close project" onClick={onClose} />
      </span>
    </div>
  );
}

// ⌘K session palette. Fuzzy match on session + workspace name; Enter activates,
// Esc closes, arrows move. Reuses flatSessions(projects) for ordering — no
// second flattener. Empty query shows the full list; no match shows a plain
// "No sessions match" row.
// ⌘K session palette on the shared PaletteShell. Fuzzy match on session +
// workspace name; Enter/click activates, Esc closes, arrows move (wraps).
// Reuses flatSessions(projects) for ordering — no second flattener. Empty
// query shows the full list; no match shows a plain "No sessions match" row.
function CommandPalette({
  query,
  setQuery,
  results,
  sel,
  setSel,
  onClose,
  onActivate,
  onOpenInbox,
}: {
  query: string;
  setQuery: (v: string) => void;
  results: Array<{ project: Project; window: TmuxWindow; score: number }>;
  sel: number;
  setSel: (n: number) => void;
  onClose: () => void;
  onActivate: (project: Project, windowIndex: number) => void;
  onOpenInbox: () => void;
}) {
  // The Inbox action is a pinned row at index 0; the session rows shift by 1.
  return (
    <PaletteShell
      label="Command palette"
      placeholder="Search sessions…"
      query={query}
      setQuery={setQuery}
      itemCount={results.length + 1}
      sel={sel}
      setSel={setSel}
      onPick={(i) => {
        if (i === 0) {
          onOpenInbox();
          return;
        }
        const r = results[i - 1];
        if (r) onActivate(r.project, r.window.index);
      }}
      onClose={onClose}
    >
      {(pick) => (
        <>
          <button
            onMouseEnter={() => setSel(0)}
            onClick={() => pick(0)}
            className={`w-full flex items-center gap-3 px-3 py-3 rounded-md text-left text-label border-l-2 ${
              sel === 0
                ? "bg-bg-soft border-l-accent text-text"
                : "border-l-transparent text-text-muted hover:bg-bg-soft"
            }`}
          >
            <span className="flex-1 min-w-0 truncate">Inbox</span>
            <span className="text-meta text-text-faint truncate">assigned · reviews · red checks</span>
          </button>
          {results.length === 0 ? (
            <div className="px-3 py-3 text-label text-text-faint">No sessions match</div>
          ) : (
            results.map((r, i) => (
              <SessionRow
                key={`${r.project.tmuxSession}/${r.window.index}`}
                name={r.window.name}
                workspace={r.project.tmuxSession}
                selected={i + 1 === sel}
                onEnter={() => setSel(i + 1)}
                onClick={() => pick(i + 1)}
              />
            ))
          )}
        </>
      )}
    </PaletteShell>
  );
}

function SessionRow({
  name,
  workspace,
  selected,
  onEnter,
  onClick,
}: {
  name: string;
  workspace: string;
  selected: boolean;
  onEnter: () => void;
  onClick: () => void;
}) {
  const ref = useSelectedIntoView<HTMLButtonElement>(selected);
  return (
    <button
      ref={ref}
      onMouseEnter={onEnter}
      onClick={onClick}
      className={`w-full flex items-center gap-3 px-3 py-3 rounded-md text-left text-label border-l-2 ${
        selected
          ? "bg-bg-soft border-l-accent text-text"
          : "border-l-transparent text-text-muted hover:bg-bg-soft"
      }`}
    >
      <span className="flex-1 min-w-0 truncate">{name}</span>
      <span className="text-meta text-text-faint truncate">{workspace}</span>
    </button>
  );
}

function RenameInput({
  value,
  onChange,
  onCommit,
  onCancel,
  size,
}: {
  value: string;
  onChange: (v: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  size: "project" | "window";
}) {
  return (
    <input
      autoFocus
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") onCommit();
        else if (e.key === "Escape") onCancel();
      }}
      onBlur={onCommit}
      className={`flex-1 bg-bg border border-accent px-1 py-0 text-meta rounded-xs focus:outline-none ${
        size === "project" ? "font-semibold normal-case tracking-normal" : ""
      }`}
    />
  );
}

