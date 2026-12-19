// The sidebar shell (UI build plan P11): the new rail (shell/WmSidebar.tsx, handed in as `rail`) in its column, the provider-limit pill above it, and what lives
// with the sidebar but is not part of the rail: the ⌘K session palette and the work inbox, and the imperative handle App's keys use (⌘N, ⌘T, ⌘K).

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { CirclePause } from "lucide-react";
import { useStore, flatSessions } from "./store";
import { PaletteShell, useSelectedIntoView } from "./PaletteShell";
import { InboxPalette } from "./InboxPalette";
import type { Project, TmuxWindow } from "../shared/types";
import { conversationWindowIndex, workspaceConversation } from "./sessionTree";
import { fuzzySessionScore } from "./chatUtils";
import { IS_WINDOWS } from "./platform";
import { SIDEBAR_WIDTH_PX } from "./explorer/layout";
import { Pill } from "./Pill";
import { FOCUS_COMPOSER_EVENT } from "./composerFocus";
import { unarmedStoppedCount } from "./usageResume";

const OPEN_SESSION_FAILED = "Couldn't open this session.";

export type SidebarHandle = {
  openNewProject: () => void;
  openNewSessionInActive: () => void;
  openPalette: () => void;
};

type Props = {
  // BET-417: the rail's + opens the NewSessionScreen: a new-project draft.
  onNewProject: () => void;
  onNewSessionInProject: (projectName: string) => void;
  // BET-1049: open the "resume after limit reset" modal from the pill (the durable indicator of stopped conversations).
  onOpenResumeModal: () => void;
  /** ⌘B: the sidebar slides away but stays mounted (`inert`, so nothing in it is reachable). */
  hidden?: boolean;
  /** The rail (shell/WmSidebar.tsx). */
  rail: ReactNode;
};

export const Sidebar = forwardRef<SidebarHandle, Props>(function Sidebar({ onNewProject, onNewSessionInProject, onOpenResumeModal, hidden = false, rail }, ref) {
  // BET-730: per-field selectors, never a bare useStore() — a no-selector destructure re-renders the whole sidebar (and the App render that hosts it) on
  // EVERY store write, incl. each streaming transcript splice.
  const projects = useStore((s) => s.projects);
  const activeProjectName = useStore((s) => s.activeProjectName);
  const usageStopped = useStore((s) => s.usageStopped);
  const setActive = useStore((s) => s.setActive);
  const storeActivateWindow = useStore((s) => s.activateWindow);
  const refresh = useStore((s) => s.refresh);
  const recentWindows = useStore((s) => s.recentWindows);
  // BET-723: errors surface as global toasts, not native alert().
  const pushAppToast = useStore((s) => s.pushAppToast);
  const unarmedStoppedCountVal = useMemo(() => unarmedStoppedCount(usageStopped), [usageStopped]);

  // BET-414: ⌘K session palette.
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteSel, setPaletteSel] = useState(0);
  // BET-795: the work inbox (⌘K → Inbox), a PaletteShell sibling of the command palette.
  const [inboxOpen, setInboxOpen] = useState(false);

  const activateWindow = async (proj: Project, idx: number): Promise<boolean> => {
    // Only tell the box to select the window when the project is ALREADY active (its PTY is mounted). When switching into a different project, setActive
    // alone lands the store view; the box PTY is (re)spawned on project switch.
    if (proj.tmuxSession === activeProjectName) {
      try {
        await storeActivateWindow(proj.tmuxSession, idx);
      } catch (e) {
        pushAppToast({ tone: "error", message: e instanceof Error ? e.message : String(e) });
        return false;
      }
    } else {
      setActive(proj.tmuxSession, idx);
    }
    return true;
  };

  // Opening a window-less conversation: the box makes (or finds) its window, then we select it. One open at a time.
  const opening = useRef(false);
  const openBySession = async (sid: string | null | undefined): Promise<boolean> => {
    if (!sid || opening.current) return false;
    opening.current = true;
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
      opening.current = false;
    }
  };

  // A workspace with one conversation (contract C4): ⌘T opens it and puts the cursor in its message box — no new chat is made. Both outcomes are reported:
  // a window opens, or a toast says why not.
  const openWorkspaceConversation = async (p: Project): Promise<void> => {
    const c = workspaceConversation(p);
    if (!c) return;
    const idx = conversationWindowIndex(p, c);
    const opened = idx != null ? await activateWindow(p, idx) : await openBySession(c.sessionId);
    if (opened) window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT, { detail: { sessionId: c.sessionId } }));
  };

  useImperativeHandle(ref, () => ({
    openNewProject: () => onNewProject(),
    openNewSessionInActive: () => {
      const target = activeProjectName;
      if (!target) return;
      const workspace = projects.find((p) => p.tmuxSession === target);
      if (workspace && workspaceConversation(workspace)) {
        void openWorkspaceConversation(workspace);
        return;
      }
      onNewSessionInProject(target);
    },
    openPalette: () => {
      setPaletteOpen(true);
      setPaletteQuery("");
      setPaletteSel(0);
    },
  }));

  // ---- ⌘K palette candidates ----
  // Reuses flatSessions(projects) for the base list — no second flattener. Empty query: sorted by recency (recentWindows, most-recently-activated first),
  // falling back to flatSessions order for never-activated windows. Non-empty query: fuzzy match + score sort.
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

  // The provider-limit pill sits above the rail.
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
      {/* Top drag strip. On macOS this is dead space the traffic-lights overlay (top-left, over the sidebar) — keep it. On Windows the caption buttons are
          top-right (over the main area), so the sidebar's top-left corner is free: drop the empty strip. */}
      {IS_WINDOWS ? null : <div className="titlebar-drag h-12 shrink-0" />}
      {resumePill && <div className="px-3 pb-2">{resumePill}</div>}
      {rail}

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
    </aside>
  );
});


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
