// The work-modes sidebar (UI build plan row 1; round 6 §1, mockup `nav.side`): Home with what needs you, Manta's own conversation, the projects (a status logo, what needs you in blue, what is
// ready in green) with "+" for a new one, then Team, Artifacts, Routines and Settings. It is the rail of today's Sidebar shell (Sidebar.tsx keeps the search palette, the confirms and the keys); this
// file only draws it, so nothing of the old rail is changed.
//
// Team opens the new Team page (P7), Artifacts the global Artifacts screen (P3, only where the box can list artifacts) and Routines the Routines page (P8); Settings opens today's panel until it is rebuilt (P10): no row leads
// nowhere. Routines carries one count: the unread runs (the summary's `unread`), not drawn at 0. Today's needs-you count of Routines is not drawn here: it lives on Needs you.
// A number with nothing behind it is not drawn (UI build plan §0 rule 2).
// A project's row opens the project's page (P2): its Overview. Right-click it (or Shift+F10, or the menu key, with it focused) for Rename and Close project: the actions of the old sidebar, on the
// project's workspace (the tmux session that holds its conversation; a project whose conversation lives in Manta's own space has no workspace of its own to close or rename).

import { useState } from "react";
import { useStore } from "../store";
import { useBoxCapability } from "../hooks/useBoxCapabilities";
import { AGENTS_TMUX_SESSION, leadAgent } from "../agentDispatch";
import { usePackageAgents } from "../packageAgents";
import { MOD_KEY } from "../platform";
import mantaMark from "../assets/manta-mark-128.png";
import { useContextMenu } from "../work/ContextMenu";
import { StatusLogo } from "../work/StatusLogo";
import { loadWorkspace } from "../work/sessionsWorkspace";
import { useSessionManage } from "../work/useSessionManage";
import { railProjects } from "../work/homeView";
import { useWorkRead } from "../work/useWorkRead";
import { errText } from "../agents/agentsView";
import { openFailure, openManta, useOpenedProject } from "./openProject";

/** Which full-pane page is open (Home, Team, Artifacts, Routines and a project's page are the new shell's own; Settings is today's panel); null when a conversation is on screen. */
export type RailPage = "home" | "project" | "team" | "artifacts" | "schedules" | "settings" | null;

const Icon = ({ d, extra }: { d: string; extra?: string }) => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d={d} />
    {extra && <path d={extra} />}
  </svg>
);

export function WmRail({ page, projectSlug = null, unreadRoutines = 0, onHome, onOpenProject, onTeam, onArtifacts, onSchedules, onSettings, onNewProject, onNavigate }: {
  page: RailPage;
  /** The project whose page is open (`page` is "project"). */
  projectSlug?: string | null;
  /** Unread routine runs (the routines summary's `unread`): the one count beside Routines. Not drawn at 0. */
  unreadRoutines?: number;
  /** Called when a row is pressed, whatever it does: the narrow layout's drawer closes on it. */
  onNavigate?: () => void;
  onHome: () => void;
  onOpenProject: (slug: string) => void;
  onTeam: () => void;
  /** Artifacts under Workspace. Not given where the box can't list artifacts: no row to nothing. */
  onArtifacts?: () => void;
  onSchedules: () => void;
  onSettings: () => void;
  onNewProject: () => void;
}) {
  const counts = useWorkRead(() => window.api.workCounts(), 0);
  const home = useWorkRead(() => window.api.workHome(), 0);
  const { agents } = usePackageAgents();
  const lead = leadAgent(agents);
  const pushAppToast = useStore((s) => s.pushAppToast);
  const updateAvailable = useStore((s) => s.updatePrompt != null);
  const activeProjectName = useStore((s) => s.activeProjectName);
  const activeWindow = useStore((s) => (s.activeProjectName ? s.activeWindowByProject[s.activeProjectName] : undefined));
  const opened = useOpenedProject();
  const [opening, setOpening] = useState<string | null>(null);
  const manage = useSessionManage();
  const ctx = useContextMenu();
  // a box with `project-start-1` offers your projects on the "+" screen too, so "+" is no longer only a new project
  const addLabel = useBoxCapability("project-start-1") === true ? "New chat or project" : "New project";

  // the workspace of a project, asked of the box the way its Conversation tab asks; a sentence says when there is none to act on
  const withWorkspace = (slug: string, name: string, act: (tmuxSession: string) => void) => {
    loadWorkspace(slug).then(
      (ws) => {
        if (ws.tmuxSession === AGENTS_TMUX_SESSION) pushAppToast({ tone: "info", message: `${name}’s conversation lives in Manta’s own space: it has no workspace of its own to close or rename.` });
        else act(ws.tmuxSession);
      },
      (e: unknown) => pushAppToast({ tone: "error", message: `Couldn’t find ${name}’s workspace: ${errText(e).replace(/[.\s]+$/, "")}.` }),
    );
  };

  const projects = railProjects(home.data, counts.data);
  const needs = counts.data?.box.needs ?? 0;
  // a conversation is on screen (no full-pane page): the project last opened from here while its window is the one showing, else Manta's when its window is
  const onScreen = page == null;
  const openedShowing = onScreen && opened != null && opened.tmuxSession === activeProjectName && opened.windowIndex === activeWindow;
  const mantaShowing = onScreen && !openedShowing && activeProjectName === AGENTS_TMUX_SESSION;

  const run = async (key: string, name: string, go: () => Promise<unknown>) => {
    if (opening) return;
    onNavigate?.();
    setOpening(key);
    try {
      await go();
    } catch (e) {
      pushAppToast({ tone: "error", message: openFailure(name, e) });
    } finally {
      setOpening(null);
    }
  };

  const current = (on: boolean) => (on ? ("page" as const) : undefined);
  const then = (f: () => void) => () => {
    onNavigate?.();
    f();
  };

  return (
    <>
    <nav className="wm-side" aria-label="Main">
      <div className="wm-brand">
        <img src={mantaMark} alt="" width={26} height={17} />
        Manta
      </div>
      <button type="button" className="wm-nav" aria-current={current(page === "home")} onClick={then(onHome)}>
        <Icon d="M2.5 7 8 2.5 13.5 7v6.5h-11z" />
        Home
        {needs > 0 && (
          <span className="wm-cnt" aria-label={`${needs} need you`}>
            {needs}
          </span>
        )}
      </button>
      <button type="button" className="wm-nav" aria-current={current(mantaShowing)} aria-busy={opening === "manta" || undefined} disabled={opening != null && opening !== "manta"} onClick={() => void run("manta", "Manta", () => openManta(lead?.slug ?? "manta"))}>
        <span className="wm-lg">
          <span className="wm-logo wm-logo-brand" aria-hidden="true" />
        </span>
        Manta
        <span className="wm-nav-note">your chat</span>
      </button>
      <div className="wm-grp">
        Projects
        <button type="button" className="wm-addp" title={`${addLabel} (${MOD_KEY}N)`} aria-label={addLabel} onClick={then(onNewProject)}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M8 3v10M3 8h10" />
          </svg>
        </button>
      </div>
      {projects.map((p) => (
        <button
          key={p.slug}
          type="button"
          className="wm-nav"
          data-testid="wm-rail-project"
          data-slug={p.slug}
          aria-current={current(projectSlug === p.slug || (openedShowing && opened?.slug === p.slug))}
          disabled={opening != null}
          onClick={then(() => onOpenProject(p.slug))}
          {...ctx.bind(`${p.name} actions`, [
            { key: "rename", label: "Rename", onSelect: () => withWorkspace(p.slug, p.name, manage.renameProject) },
            { key: "close", label: "Close project", danger: true, onSelect: () => withWorkspace(p.slug, p.name, manage.closeProject) },
          ])}
        >
          <span className="wm-lg">
            <StatusLogo state={p.logo} />
          </span>
          {p.name}
          {p.needs > 0 && (
            <span className="wm-cnt" aria-label={`${p.needs} need you`}>
              {p.needs}
            </span>
          )}
          {p.ready > 0 && (
            <span className="wm-cnt wm-cnt-ok" aria-label={`${p.ready} ready`} title="Ready for you">
              {p.ready}
            </span>
          )}
        </button>
      ))}
      <div className="wm-grp">Workspace</div>
      <button type="button" className="wm-nav" aria-current={current(page === "team")} onClick={then(onTeam)}>
        <Icon d="M2 13c.5-2 2-3 4-3s3.5 1 4 3M10 10.2c1.8 0 3.2.9 3.8 2.8" extra="M6 3.7a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6zM11.5 4.7a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z" />
        Team
      </button>
      {onArtifacts && (
        <button type="button" className="wm-nav" aria-current={current(page === "artifacts")} onClick={then(onArtifacts)}>
          <Icon d="M2.5 5.5 8 2.5l5.5 3v5L8 13.5l-5.5-3z" extra="M2.5 5.5 8 8.5l5.5-3M8 8.5v5" />
          Artifacts
        </button>
      )}
      <button type="button" className="wm-nav" aria-current={current(page === "schedules")} onClick={then(onSchedules)}>
        <Icon d="M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3l2 1.5" />
        Routines
        {unreadRoutines > 0 && (
          <span className="wm-cnt" aria-label={`${unreadRoutines} unread`} title="Unread reports">
            {unreadRoutines}
          </span>
        )}
      </button>
      <div className="wm-bottom">
        <button type="button" className="wm-nav" aria-current={current(page === "settings")} onClick={then(onSettings)}>
          <Icon d="M8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" />
          Settings
          {updateAvailable && <span className="wm-update-dot" title="An update is ready to install — see Settings → General → About" aria-label="Update available" />}
        </button>
      </div>
    </nav>
    {ctx.menu}
    {manage.dialogs}
    </>
  );
}
