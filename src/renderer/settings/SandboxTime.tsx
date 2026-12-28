// Settings → Servers, "Where sandbox time goes": how sandbox time splits, overall, by project and step by step inside one task. Reporting
// only: the buttons that open a project or a task are the only controls. Design: docs/screens/servers/ (time-report-mockup.html wins);
// spec docs/superpowers/specs/2026-12-28-sandbox-time-report.md. CSS: `.wm-time*` in settingsWm.css.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { SandboxTime as Report, ServersList, TimeSteps, TimeTask } from "../../shared/servers";
import { formatTimerDuration, isUnknownChannelError } from "../chatUtils";
import { UpdateBoxNote } from "../components/UpdateBoxNote";
import { PulseDot } from "./ServersParts";
import { serverTime } from "./serversView";
import {
  PARTS, biggest, hours, insideText, mostly, otherLine, partsOf, percent, runningLine, splitLine, stepBar, stepName, summaryLine, totalOf,
} from "./sandboxTimeView";

const POLL_MS = 30_000;
const AGAIN_MS = 1_000;
const SENTENCE = "Your box couldn’t read this just now. It tries again by itself.";
const OLDER = "Update your box to see where sandbox time goes";
const NONE_YET = "No task has run in a sandbox yet. Once one has, you see here how much of its time went to tests, builds and the model.";
const NOTE =
  "These are estimates. A command that does several things counts once, as tests if it ran any, so tests read a bit high and builds a bit low. When the model works while a command runs, that counts as model. Pauses over 2 minutes are left out, so this counts a little less than agent hours do.";

/** A task's steps as last read; `rev` and `at` say of which answer, `failed` that the last read didn't work. */
type Steps = { rev: string; at: number; data?: TimeSteps; failed?: boolean };

export function SandboxTime({ list }: { list: ServersList | null }) {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [older, setOlder] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [steps, setSteps] = useState<ReadonlyMap<string, Steps>>(new Map());

  const alive = useRef(true);
  const reading = useRef(false);
  const again = useRef<ReturnType<typeof setTimeout> | null>(null);
  const answered = useRef(false);
  const stepsRef = useRef(steps);
  const asked = useRef(new Map<string, number>());
  const root = useRef<HTMLElement>(null);
  /** The row that had the focus when an update arrived. */
  const focused = useRef<{ key: string; project: string } | null>(null);
  stepsRef.current = steps;

  const keepFocus = () => {
    const row = document.activeElement;
    focused.current = row instanceof HTMLElement && root.current?.contains(row) && row.dataset.key ? { key: row.dataset.key, project: row.dataset.project ?? "" } : null;
  };

  const load = useCallback(async () => {
    if (reading.current) return;
    reading.current = true;
    if (again.current) clearTimeout(again.current);
    try {
      const r = await window.api.serversTime();
      if (!alive.current) return;
      keepFocus();
      setOlder(false);
      if ("ok" in r) setError(r.message);
      else {
        setError(null);
        setReport(r);
        if (r.reading) again.current = setTimeout(() => void load(), AGAIN_MS);
        // with one project it is open from the start, and only then
        else if (!answered.current) {
          answered.current = true;
          if (r.projects.length === 1) setOpen(new Set([`p:${r.projects[0].id}`]));
        }
      }
    } catch (e) {
      if (!alive.current) return;
      if (isUnknownChannelError(e instanceof Error ? e.message : String(e))) setOlder(true);
      else {
        console.warn("[sandboxTime] the report could not be read:", e);
        setError(SENTENCE);
      }
    } finally {
      reading.current = false;
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      alive.current = false;
      clearInterval(timer);
      if (again.current) clearTimeout(again.current);
    };
  }, [load]);

  const readSteps = useCallback(async (task: TimeTask, at: number) => {
    const mine = (asked.current.get(task.id) ?? 0) + 1;
    asked.current.set(task.id, mine);
    const keep = (next: (old: Steps | undefined) => Steps) => {
      if (!alive.current || asked.current.get(task.id) !== mine) return;
      keepFocus();
      setSteps((all) => new Map(all).set(task.id, next(all.get(task.id))));
    };
    // (the old steps stay until the new ones are in)
    setSteps((all) => new Map(all).set(task.id, { ...all.get(task.id), rev: task.rev, at }));
    try {
      const r = await window.api.serversTimeSteps(task.id);
      if ("ok" in r) keep((old) => ({ ...old, rev: task.rev, at, failed: true }));
      else keep(() => ({ rev: task.rev, at, data: r }));
    } catch (e) {
      console.warn("[sandboxTime] a task's steps could not be read:", e);
      keep((old) => ({ ...old, rev: task.rev, at, failed: true }));
    }
  }, []);

  // steps are asked for when a task is opened, and again only for one that changed, runs, or couldn't be read
  useEffect(() => {
    if (!report || report.reading) return;
    for (const task of report.projects.flatMap((p) => p.tasks)) {
      if (!open.has(`t:${task.id}`)) continue;
      const have = stepsRef.current.get(task.id);
      if (!have || have.rev !== task.rev || (have.at !== report.at && (task.running || have.failed))) void readSteps(task, report.at);
    }
  }, [report, open, readSteps]);

  // React moves rows when the order changes, and a moved button can lose the focus: it goes back to the same row, else its project's
  useLayoutEffect(() => {
    const was = focused.current;
    focused.current = null;
    if (!was || document.activeElement !== document.body) return;
    const rows = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-key]") ?? []);
    const target = rows.find((r) => r.dataset.key === was.key) ?? rows.find((r) => r.dataset.key === `p:${was.project}`) ?? root.current?.querySelector<HTMLElement>("h2");
    target?.focus({ preventScroll: true });
  });

  const toggle = (key: string) =>
    setOpen((now) => {
      const next = new Set(now);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const sandboxes = list?.sandboxes;
  const empty = report && !report.reading && report.tasks === 0;
  const anyOn = !!sandboxes?.some((s) => s.state !== "off");
  if (!older && empty && sandboxes !== undefined && !anyOn) return null;

  const names = report && report.providers.length > 1 ? new Map(report.providers.map((id) => [id, sandboxes?.find((s) => s.id === id)?.name ?? id])) : null;
  const skeleton = !report ? !error : report.reading === true || (report.tasks === 0 && !list);

  return (
    <section ref={root} aria-labelledby="time-h" className="pt-3">
      <h2 id="time-h" tabIndex={-1} className="wm-group-h">
        Where sandbox time goes
      </h2>
      {older ? (
        <UpdateBoxNote text={OLDER} />
      ) : skeleton ? (
        <ul className="wm-card" aria-busy="true" aria-label="Loading where sandbox time goes">
          <li>
            <span className="mb-3 block h-2 w-36 rounded-xs bg-fill-active motion-safe:animate-pulse" />
            <span className="block h-2 w-72 rounded-xs bg-fill-active motion-safe:animate-pulse" />
          </li>
        </ul>
      ) : !report || (error && report.tasks === 0) ? (
        <Sentence text={error ?? SENTENCE} />
      ) : (
        <>
          {error && (
            <p role="alert" className="wm-time-foot mb-2">
              {error}
            </p>
          )}
          {report.tasks === 0 ? (
            <Sentence text={NONE_YET} />
          ) : (
            <Figures report={report} open={open} toggle={toggle} steps={steps} names={names} />
          )}
        </>
      )}
    </section>
  );
}

const Sentence = ({ text }: { text: string }) => (
  <ul className="wm-card">
    <li>
      <p className="wm-time-foot">{text}</p>
    </li>
  </ul>
);

interface Rows {
  open: ReadonlySet<string>;
  toggle: (key: string) => void;
  steps: ReadonlyMap<string, Steps>;
  names: Map<string, string> | null;
}

function Figures({ report, ...rows }: { report: Report } & Rows) {
  const total = totalOf(report.ms);
  const line = summaryLine(total, report.tasks, report.since);
  const parts = partsOf(report.ms);
  const sorted = [...parts.slice(0, 4).sort((a, b) => b.share - a.share), parts[4]];
  const other = otherLine(report.ms, "all");
  return (
    <ul className="wm-card wm-time">
      <li>
        <p className="wm-time-sum">
          <b>{line.about}</b> {line.rest}
        </p>
        <table className="wm-time-all">
          <caption className="sr-only">All projects: share of the time and hours</caption>
          <thead className="sr-only">
            <tr>
              <th scope="col">Part</th>
              <td />
              <th scope="col">Share</th>
              <th scope="col">Hours</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((p) => (
              <tr key={p.id}>
                <th scope="row">{p.id === "model" ? "Model working" : p.label}</th>
                <td>
                  <span className="wm-meter-bar" aria-hidden="true">
                    <i style={{ width: `${p.share}%` }} />
                  </span>
                </td>
                <td>{percent(p.share)}</td>
                <td>{hours(p.ms)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {other && <p className="wm-time-foot wm-time-other">{other}</p>}
      </li>
      <li>
        <div className="wm-time-projects">
          <div className="wm-time-cols">
            <h3 className="wm-time-h">Project</h3>
            <span aria-hidden="true">Time</span>
            {PARTS.map((p) => (
              <span key={p.id} aria-hidden="true">
                {p.label}
              </span>
            ))}
          </div>
          <ul className="wm-time-list" aria-label="By project">
            {report.projects.map((p) => (
              <Project key={p.id} project={p} at={report.at} {...rows} />
            ))}
          </ul>
        </div>
      </li>
      <li>
        <p className="wm-time-foot">{NOTE}</p>
      </li>
    </ul>
  );
}

/** The row's one control: it opens what is under the row. */
function Opener({ id, project, open, toggle, children }: { id: string; project: string; open: boolean; toggle: (key: string) => void; children: ReactNode }) {
  return (
    <button type="button" className="wm-time-open" data-key={id} data-project={project} aria-expanded={open} aria-controls={open ? `time-${id}` : undefined} onClick={() => toggle(id)}>
      <ChevronRight size={12} aria-hidden="true" />
      <span>{children}</span>
    </button>
  );
}

const Label = ({ children }: { children: string }) => <span className="wm-time-lbl">{children} </span>;

function Project({ project, at, ...rows }: { project: Report["projects"][number]; at: number } & Rows) {
  const key = `p:${project.id}`;
  const open = rows.open.has(key);
  const parts = partsOf(project.ms);
  const top = biggest(parts).id;
  const other = otherLine(project.ms, "project");
  return (
    <li>
      <div className="wm-time-row">
        <h4>
          <Opener id={key} project={project.id} open={open} toggle={rows.toggle}>
            {project.name}
          </Opener>
          {project.running > 0 && (
            <span className="wm-time-run">
              <PulseDot />
              {project.running} running
            </span>
          )}
        </h4>
        <span>
          <Label>Time</Label>
          {hours(totalOf(project.ms))}
        </span>
        {parts.map((p) => (
          <span key={p.id}>
            <Label>{p.label}</Label>
            {p.id === top ? <b>{percent(p.share)}</b> : percent(p.share)}
          </span>
        ))}
      </div>
      {open && (
        <div className="wm-time-in" id={`time-${key}`}>
          {other && <p className="wm-time-foot">{other}</p>}
          <div className="wm-time-tasks">
            <div className="wm-time-cols" aria-hidden="true">
              <span>Latest tasks</span>
              <span>Started</span>
              <span>Time</span>
              <span>Mostly</span>
            </div>
            <ul className="wm-time-list" aria-label={`${project.name}: latest tasks`}>
              {project.tasks.map((t) => (
                <Task key={t.id} task={t} project={project.id} at={at} {...rows} />
              ))}
            </ul>
          </div>
        </div>
      )}
    </li>
  );
}

function Task({ task, project, at, open: all, toggle, steps, names }: { task: TimeTask; project: string; at: number } & Rows) {
  const key = `t:${task.id}`;
  const open = all.has(key);
  const title = task.title || "Untitled task";
  const running = runningLine(task, at);
  return (
    <li>
      <div className="wm-time-row">
        <h5>
          <Opener id={key} project={project} open={open} toggle={toggle}>
            {title}
            {names && <small> {names.get(task.provider) ?? task.provider}</small>}
          </Opener>
          {running && (
            <span className="wm-time-run">
              <PulseDot />
              {running}
            </span>
          )}
        </h5>
        <span>
          <Label>Started</Label>
          {serverTime(task.from, at)}
        </span>
        <span>{formatTimerDuration(totalOf(task.ms))}</span>
        <span>{totalOf(task.ms) > 0 ? mostly(task.ms) : ""}</span>
      </div>
      {open && (
        <div className="wm-time-in" id={`time-${key}`}>
          <Opened task={task} title={title} at={at} steps={steps.get(task.id)} />
        </div>
      )}
    </li>
  );
}

function Opened({ task, title, at, steps }: { task: TimeTask; title: string; at: number; steps: Steps | undefined }) {
  const data = steps?.data;
  return (
    <>
      <p className="wm-time-split">{splitLine(task.ms)}</p>
      {steps?.failed && (
        <p role="alert" className="wm-time-foot">
          {SENTENCE}
        </p>
      )}
      {!data && !steps?.failed && (
        <div aria-busy="true" aria-label="Loading steps">
          <span className="block h-2 w-60 rounded-xs bg-fill-active motion-safe:animate-pulse" />
        </div>
      )}
      {data && (
        <table className="wm-time-steps">
          <caption className="sr-only">{title}: what ran, in order</caption>
          <colgroup>
            <col />
            <col />
            <col />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">Started</th>
              <th scope="col">Step</th>
              <th>
                <span className="sr-only">When, within the task</span>
              </th>
              <th scope="col">Time</th>
            </tr>
          </thead>
          <tbody>
            {data.steps.map((s) => {
              const bar = stepBar(s, data);
              const pause = s.kind === "pause";
              return (
                <tr key={`${s.from}-${s.kind}`} className={pause ? "quiet" : undefined}>
                  <td>{serverTime(s.from, at)}</td>
                  <th scope="row">
                    {stepName(s.kind)}
                    {s.runs > 1 && <small>{s.runs} runs</small>}
                    {s.inside && <small>{insideText(s.inside)}</small>}
                    {s.now && (
                      <>
                        {" "}
                        <span className="now">
                          <PulseDot />
                          Running now
                        </span>
                      </>
                    )}
                  </th>
                  <td>
                    {!pause && (
                      <span className="wm-time-trk" aria-hidden="true">
                        <i style={{ left: `min(${bar.left}%, 100% - 3px)`, width: `${bar.width}%` }} />
                      </span>
                    )}
                  </td>
                  <td>{formatTimerDuration(s.to - s.from)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}
