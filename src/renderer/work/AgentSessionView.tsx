// An agent's session, read-only (UI build plan row 13, P5; round 9 §3, mockup `#session`): Manta's brief, then the steps, under a top bar of Task #n (the task panel), Terminal, Resume (a paused task) and Stop, and ONE
// input, "Tell Manta about #n…". There is no composer bound to the agent's session: what is typed goes to the PROJECT's conversation, framed with the task's number, by the same send the Overview's
// box makes (`InstructBox`, `instruct.ts`: a running turn takes it as a steer, the draft is kept on a failure). "Agents are steered through Manta."
//
// Reads: the box's `agents:tasks` (App's, handed in: the header, and whether it runs), and the session's messages (`opencode:messages`, with the box's run views), read again on the
// box's stream frames for that session (a message changed, a run moved, the turn ended) and never on a timer. A control without its action is not drawn: Task #n needs a task, Terminal a
// terminal to open, Stop a running task of its own and the call, the input a transport that can send to the project's conversation.

import { useMemo, useState } from "react";
import type { FleetTasks } from "../../shared/types";
import { errText } from "../agents/agentsView";
import { rowKey } from "../agents/fleetView";
import { StopTaskDialog } from "../agents/StopTaskDialog";
import { useAgentsRead, type AgentsRead } from "../agents/useAgentsRead";
import { Button } from "../Button";
import { formatClockTime } from "../chatUtils";
import { opencodeMessagesTracked } from "../runEpoch";
import { InstructBox, canTell } from "./InstructBox";
import { ReadState } from "./ReadState";
import { SessionBar } from "./SessionBar";
import { StatusLogo } from "./StatusLogo";
import { StepItem } from "./StepsLine";
import { aboutSession, briefAndSteps, sessionHead } from "./agentSession";
import { windowRows } from "./sessionsView";
import { useResolvedWorkspace, useSessionWords } from "./sessionsWorkspace";
import { openWorkItem } from "./taskPanelStore";
import { WmScroll } from "./WmGlass";

/** The stream frames that mean the session's messages changed (not the text deltas: the view draws no text). */
const CHANGED = new Set(["messageChanged", "toolRuns", "running", "turnComplete"]);

export function AgentSessionView({ slug, name, sessionKey, tasks, fromRun, onBack, onOpenTerminal, onOpenMenu, menuOpen }: {
  slug: string;
  name: string;
  /** The row's key in `agents:tasks`. */
  sessionKey: string;
  tasks: AgentsRead<FleetTasks>;
  /**
   * Opened from a routine run's report page: the run's session (the box's list holds today's rows only, so an older run has no row to find it by), what to call it, and where back goes (the report
   * page, not the Sessions tab). With a row in the list the header is the row's; without one the steps are all there is to say.
   */
  fromRun?: { sessionId: string; title: string; backLabel: string; onBack: () => void };
  /** Back to the project's Sessions tab. */
  onBack: () => void;
  onOpenTerminal: (tmuxSession: string, windowIndex: number) => void;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const { catalogue, agentName, now } = useSessionWords();

  const run = tasks.data?.running.find((t) => rowKey(t) === sessionKey);
  const end = run ? undefined : tasks.data?.ended.find((t) => rowKey(t) === sessionKey);
  const row = run ? ({ kind: "running", task: run } as const) : end ? ({ kind: "ended", task: end } as const) : null;
  const head = row ? sessionHead(row, now, catalogue, agentName) : null;
  const sessionId = row?.task.sessionId ?? fromRun?.sessionId ?? null;

  const read = useAgentsRead(sessionId ? () => opencodeMessagesTracked(sessionId, { view: true }) : null, sessionId, {
    hints: (fire) => [window.api.onStreamEvent?.((ev) => ev.sessionId === sessionId && CHANGED.has(ev.sub) && fire())],
  });
  const { brief, steps } = useMemo(() => (read.data ? briefAndSteps(read.data) : { brief: null, steps: [] }), [read.data]);

  // Terminal: the project's own (its first terminal window), where it has one. The workspace is the one the Sessions tab resolved: this view asks the box nothing for it.
  const ws = useResolvedWorkspace(slug);
  const terminal = ws.workspace ? windowRows(ws.project, ws.workspace.mainIndex).terminals[0] : undefined;

  // Stop: today's confirmation, then the box's stop
  const canStop = typeof window.api.delegateStop === "function";
  const [confirming, setConfirming] = useState(false);
  const [stop, setStop] = useState<{ busy: boolean; done: boolean; error: string | null }>({ busy: false, done: false, error: null });
  const doStop = async () => {
    if (!head) return;
    setStop({ busy: true, done: false, error: null });
    try {
      const res = await window.api.delegateStop(head.jobId);
      if (!res?.ok) {
        setStop({ busy: false, done: false, error: res?.error || "The box didn’t answer, so it’s still running." });
        return;
      }
      setStop({ busy: false, done: true, error: null });
      await tasks.reload();
    } catch (e) {
      setStop({ busy: false, done: false, error: errText(e) });
    }
  };

  // Resume: a task the user paused goes on (the box refuses with a sentence when it can't: the cap is full, say)
  const canResume = typeof window.api.delegateResume === "function";
  const [resume, setResume] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const doResume = async () => {
    if (!head) return;
    setResume({ busy: true, error: null });
    try {
      const res = await window.api.delegateResume(head.jobId);
      if (!res?.ok) {
        setResume({ busy: false, error: res?.error || "The box refused to resume it." });
        return;
      }
      setResume({ busy: false, error: null });
      await tasks.reload();
    } catch (e) {
      setResume({ busy: false, error: errText(e) });
    }
  };

  const about = head ? aboutSession(head) : null;
  const title = head ? `${head.number != null ? `#${head.number} ` : ""}${head.title}` : (fromRun?.title ?? "Session");

  return (
    <div className="wm-screen" data-screen="wm-agent-session">
      <SessionBar project={name} crumb={fromRun?.backLabel} title={title} onBack={fromRun ? fromRun.onBack : onBack} onOpenMenu={onOpenMenu} menuOpen={menuOpen}>
        {head?.number != null && (
          <Button tone="ghost" onClick={() => openWorkItem({ item: head.number as number, project: slug, number: head.number, title: head.title })}>
            Task #{head.number}
          </Button>
        )}
        {terminal && ws.workspace && (
          <Button tone="ghost" onClick={() => onOpenTerminal(ws.workspace!.tmuxSession, terminal.windowIndex)}>
            Terminal
          </Button>
        )}
        {head?.paused && head.isTask && canResume && !stop.done && (
          <Button tone="ghost" onClick={() => void doResume()} disabled={resume.busy}>
            {resume.busy ? "Resuming…" : "Resume"}
          </Button>
        )}
        {head?.running && head.isTask && canStop && !stop.done && (
          <Button tone="ghost" onClick={() => setConfirming(true)} disabled={stop.busy}>
            {stop.busy ? "Stopping…" : "Stop"}
          </Button>
        )}
        {stop.done && <span className="wm-top-note">Stopped</span>}
      </SessionBar>
      <WmScroll>
        <div className="wm-conv">
          {fromRun == null && tasks.error != null && head == null ? (
            <ReadState loading={false} error={tasks.error} subject="this session" onRetry={() => void tasks.reload()} />
          ) : head == null && fromRun == null ? (
            tasks.data == null ? (
              <ReadState loading={tasks.loading} error={null} subject="this session" onRetry={() => void tasks.reload()} />
            ) : (
              <p className="wm-note" role="status">
                This session isn’t in the box’s list any more.
              </p>
            )
          ) : (
            <>
              {head && (
                <div className="wm-sesshead">
                  <StatusLogo state={head.logo} />
                  <span>
                    <b>{head.state}</b> · {head.line}
                  </span>
                </div>
              )}
              {stop.error && (
                <p className="wm-err" role="alert">
                  Couldn’t stop it: {stop.error.replace(/[.\s]+$/, "")}.
                </p>
              )}
              {resume.error && (
                <p className="wm-err" role="alert">
                  Couldn’t resume it: {resume.error.replace(/[.\s]+$/, "")}.
                </p>
              )}
              {read.error != null ? (
                <ReadState loading={false} error={read.error} subject="this session’s steps" onRetry={() => void read.reload()} />
              ) : sessionId == null ? (
                <p className="wm-note" role="status">
                  This session has no transcript to read.
                </p>
              ) : read.data == null ? (
                <ReadState loading={read.loading} error={null} subject="this session’s steps" onRetry={() => void read.reload()} />
              ) : (
                <>
                  {brief && (
                    <div className="wm-mt">
                      <span className="wm-av" aria-hidden="true">
                        {(head?.agent ?? "Manta").slice(0, 1).toUpperCase()}
                      </span>
                      <div className="wm-bub">
                        <p>
                          <b>Brief from Manta</b>
                          {brief.at != null && ` · ${formatClockTime(brief.at)}`}
                        </p>
                        <p className="wm-brief">{brief.text}</p>
                      </div>
                    </div>
                  )}
                  {(steps.length > 0 || head?.now) && (
                    <ol className="wm-step-list wm-step-list-session" aria-label="Steps">
                      {steps.map((r) => (
                        <StepItem key={r.key} row={r} showThinking={false} />
                      ))}
                      {head?.now && (
                        <li className="wm-step wm-step-now">
                          <StatusLogo state="run" />
                          <span className="wm-step-text">
                            <b>{head.now}</b>
                          </span>
                          <span className="wm-step-tm">now</span>
                        </li>
                      )}
                    </ol>
                  )}
                </>
              )}
            </>
          )}
        </div>
        {about && head && canTell() && (
          <InstructBox
            slug={slug}
            name={name}
            about={{
              key: `${slug}:session:${sessionKey}`,
              placeholder: `Tell Manta about ${about.ref}…`,
              label: `Message to Manta about ${about.ref}`,
              frame: about.frame,
              sent: `Sent to Manta in the ${name} conversation${head.running ? `; Manta passes it to ${head.agent} at the next step` : ""}.`,
              hint: `Agents are steered through Manta; there’s no direct chat with ${head.agent}.`,
            }}
          />
        )}
      </WmScroll>
      <StopTaskDialog
        open={confirming}
        title={head?.title ?? ""}
        onClose={(stopIt) => {
          setConfirming(false);
          if (stopIt) void doStop();
        }}
      />
    </div>
  );
}
