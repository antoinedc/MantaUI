// The project's Sessions tab (UI build plan row 12, P5; round 9 §3, mockup `#sessions`): what used to sit under the project in the sidebar, in three groups. Conversations: the project's own,
// marked "Main", then the chats you started. Agent sessions: the running ones first, each with the breathing logo, then the finished ones folded under "N finished since …".
// New chat is in the header. A chat's row has Close, Rename and Pin on its context menu (right-click, Shift+F10 or the menu key with the row focused): the actions of
// the old sidebar; a pinned row is listed first in its group and says so. A row that has nothing to open is not a button. A group with nothing in it is not drawn (Conversations always has Main).
//
// Reads: the workspace (`sessionsWorkspace.ts`), the windows (the store), the box's `agents:tasks` (App's one read, fresh by the box's hints). No polling: "running for 28 min" moves on the
// clock tick, which is a render and never a read.

import { useMemo, useState, type ReactNode } from "react";
import type { FleetTasks } from "../../shared/types";
import type { AgentsRead } from "../agents/useAgentsRead";
import { errText } from "../agents/agentsView";
import { Button } from "../Button";
import { windowPinId } from "../chatUtils";
import { useBoxCapability } from "../hooks/useBoxCapabilities";
import { useStore } from "../store";
import { useContextMenu, type MenuAction, type MenuTriggers } from "./ContextMenu";
import { ReadState } from "./ReadState";
import { StatusLogo, type LogoState } from "./StatusLogo";
import { visitOf } from "./projectVisit";
import { useRunRecoveries } from "./recoveryState";
import { newChat } from "./sessionsActions";
import { activeText, agentSessions, finishedLabel, windowRows, type AgentSessionRow } from "./sessionsView";
import { useProjectWorkspace, useSessionWords } from "./sessionsWorkspace";
import { useSessionManage } from "./useSessionManage";

export type SessionsActions = {
  /** The project's own conversation (its Conversation tab). */
  openMain: () => void;
  /** A chat you started. */
  openChat: (sessionId: string) => void;
  openAgent: (key: string) => void;
  /** Back to the tab from a session opened under it. */
  back: () => void;
};

function Row({ logo, logoLabel, title, tag, sub, onOpen, name, menu }: { logo?: LogoState; logoLabel?: string; title: ReactNode; tag?: string; sub?: ReactNode; onOpen: (() => void) | null; name: string; menu?: MenuTriggers }) {
  const body = (
    <>
      <StatusLogo state={logo ?? "idle"} label={logoLabel} />
      <span className="wm-sr-t">
        {title}
        {sub ? <small>{sub}</small> : null}
      </span>
      {tag ? <span className="wm-tag">{tag}</span> : <span />}
    </>
  );
  return onOpen ? (
    <button type="button" className="wm-ses-row" data-testid="wm-session-row" data-name={name} onClick={onOpen} {...menu}>
      {body}
    </button>
  ) : (
    <div className="wm-ses-row wm-ses-still" data-testid="wm-session-row" data-name={name} tabIndex={menu ? 0 : undefined} {...menu}>
      {body}
    </div>
  );
}

function AgentRow({ r, onOpen }: { r: AgentSessionRow; onOpen: (key: string) => void }) {
  return (
    <Row
      logo={r.logo}
      logoLabel={r.logoLabel}
      name={r.title}
      title={
        <b>
          {r.number != null && <span className="wm-id">#{r.number}</span>}
          {r.title}
        </b>
      }
      sub={r.sub}
      onOpen={r.sessionId ? () => onOpen(r.key) : null}
    />
  );
}

export function SessionsTab({ slug, name, tasks, actions }: { slug: string; name: string; tasks: AgentsRead<FleetTasks>; actions: SessionsActions }) {
  const ws = useProjectWorkspace(slug);
  const { project } = ws;
  const { catalogue, agentName, now } = useSessionWords();
  const manage = useSessionManage();
  const ctx = useContextMenu();
  const pinned = useStore((s) => s.pinnedWindows);
  const togglePin = useStore((s) => s.togglePin);
  const pushAppToast = useStore((s) => s.pushAppToast);
  // New chat starts in the project's own folder, which only the box knows (a box without `project-start-1` can't say: as before)
  const asksFolder = useBoxCapability("project-start-1") === true;
  const [starting, setStarting] = useState(false);
  const startChat = async (tmuxSession: string) => {
    setStarting(true);
    try {
      await newChat(tmuxSession, asksFolder ? slug : null);
    } catch (e) {
      pushAppToast({ tone: "error", message: `Couldn’t start a chat in ${name}: ${errText(e)}` });
    } finally {
      setStarting(false);
    }
  };

  const statuses = useStore((s) => (ws.workspace ? s.status[ws.workspace.tmuxSession] : undefined));
  const wins = useMemo(() => windowRows(project, ws.workspace?.mainIndex ?? null, statuses), [project, ws.workspace?.mainIndex, statuses]);
  const lastActive = (at: number | null) => (at != null ? `last active ${activeText(at, now)}` : null);
  // finished since the person's last look (the Overview's Earlier keeps it for the visit); none known: today
  const since = visitOf(slug).earlier?.since ?? null;
  const recoveries = useRunRecoveries();
  const agentRows = agentSessions(tasks.data, slug, now, catalogue, agentName, since, recoveries);

  // a window's menu: Rename, Pin / Unpin, Close; a pinned row is first in its group and tagged
  const tmux = ws.workspace?.tmuxSession ?? null;
  const isPinned = (index: number) => tmux != null && pinned.includes(windowPinId(tmux, index));
  const pinnedFirst = <T extends { windowIndex: number }>(rows: T[]): T[] => [...rows].sort((a, b) => Number(isPinned(b.windowIndex)) - Number(isPinned(a.windowIndex)));
  const menuOf = (w: { windowIndex: number; name: string }): MenuTriggers | undefined => {
    if (tmux == null) return undefined;
    const on = isPinned(w.windowIndex);
    const actions: MenuAction[] = [
      { key: "rename", label: "Rename", onSelect: () => manage.renameWindow(tmux, w.windowIndex, w.name) },
      { key: "pin", label: on ? "Unpin" : "Pin", onSelect: () => void togglePin(windowPinId(tmux, w.windowIndex)).catch((e: unknown) => pushAppToast({ tone: "error", message: `Couldn’t ${on ? "unpin" : "pin"} ${w.name}: ${errText(e)}` })) },
      { key: "close", label: "Close chat", danger: true, onSelect: () => manage.closeWindow(tmux, w.windowIndex, w.name) },
    ];
    return ctx.bind(`${w.name} actions`, actions);
  };

  const failed = ws.error ?? (tasks.error != null && tasks.data == null ? tasks.error : null);
  // an older box has no `agents:tasks` (`unsupported`): its tab simply has no agent sessions
  const pending = ws.workspace == null || (tasks.data == null && tasks.error == null && !tasks.unsupported);

  return (
    <div className="wm-screen" data-screen="wm-sessions">
      <div className="wm-scroll">
        <div className="wm-page">
          <div className="wm-titlerow">
            <h1>Sessions</h1>
            <span className="wm-sp" />
            {ws.workspace && (
              <Button tone="default" disabled={starting} onClick={() => void startChat(ws.workspace!.tmuxSession)}>
                New chat
              </Button>
            )}
          </div>
          {failed != null ? (
            <div className="wm-card">
              <ReadState loading={false} error={failed} subject={`${name}’s sessions`} onRetry={() => (ws.error != null ? ws.retry() : void tasks.reload())} />
            </div>
          ) : pending ? (
            <ReadState loading error={null} subject={`${name}’s sessions`} onRetry={() => {}} />
          ) : (
            <div className="wm-slist">
              <section aria-labelledby="wm-ses-conv">
                <h2 id="wm-ses-conv">Conversations</h2>
                <div className="wm-card">
                  {wins.main && (
                    <Row
                      logo="you"
                      name={name}
                      title={
                        <>
                          <b>{name}</b> <span className="wm-muted">· project conversation with Manta</span>
                        </>
                      }
                      tag="Main"
                      sub={lastActive(wins.main.at)}
                      onOpen={actions.openMain}
                    />
                  )}
                  {pinnedFirst(wins.chats).map((c) => (
                    <Row key={c.windowIndex} logo="idle" name={c.name} tag={isPinned(c.windowIndex) ? "Pinned" : undefined} menu={menuOf(c)} title={<b>{c.name}</b>} sub={["you started it", lastActive(c.at)].filter(Boolean).join(" · ")} onOpen={c.sessionId ? () => actions.openChat(c.sessionId as string) : null} />
                  ))}
                </div>
              </section>
              {(agentRows.running.length > 0 || agentRows.finished.length > 0) && (
                <section aria-labelledby="wm-ses-agent">
                  <h2 id="wm-ses-agent">Agent sessions</h2>
                  <div className="wm-card">
                    {agentRows.running.map((r) => (
                      <AgentRow key={r.key} r={r} onOpen={actions.openAgent} />
                    ))}
                    {agentRows.finished.length > 0 && (
                      <details className="wm-fold">
                        <summary className="wm-ses-row wm-fold-sum">
                          <span />
                          <span className="wm-muted">{finishedLabel(agentRows.finished.length, agentRows.sinceLabel)}</span>
                          <span />
                        </summary>
                        {agentRows.finished.map((r) => (
                          <AgentRow key={r.key} r={r} onOpen={actions.openAgent} />
                        ))}
                      </details>
                    )}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
      {ctx.menu}
      {manage.dialogs}
    </div>
  );
}
