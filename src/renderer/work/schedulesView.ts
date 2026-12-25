// What the new Schedules screens say (UI build plan row 21, round 9 §2, mockup `#routines` and `#schedule`): pure functions from the routines summary and a routine's detail to the words and
// states the rows draw. No React here (the `chatUtils` rule), so every sentence is tested on its own.
//
//   list      one card per project; a row = the last run's state as the status logo, the name, the cadence in words with the next run, and the last outcome in one phrase
//   filters   Project (any one) and Last run (Report ready · Failed · Nothing to report); a routine that never ran, or is running, is only in "All"
//   detail    the runs newest first, each with its outcome and what it found, then the next run
//
// Times are the system's clock and locale, like the Artifacts rows (round 7b): a weekday and a month come from `Intl`, the clock is the app's own `H:MM`.

import type { Routine, RoutineNotify, RoutineRun, RoutinesSummary } from "../../shared/routines";
import { DOW_PLURAL, NO_PROJECT_LABEL, cadenceText, calendarDaysFrom, clockHM, cronToSchedule, isPausedRoutine, ordinal, projectLabel } from "../routinesView";
import type { LogoState } from "./StatusLogo";

/** The state of a routine's last run, in the mockup's words: `rep` a report is ready, `ok` nothing to report, `fail` it didn't finish. */
export type LastRunKind = "rep" | "ok" | "fail" | "run" | "queued" | "you" | "stopped" | "none";

export function lastRunKind(run: Pick<RoutineRun, "status" | "report"> | null | undefined): LastRunKind {
  if (!run) return "none";
  switch (run.status) {
    case "done":
      return run.report?.outcome === "findings" ? "rep" : "ok";
    case "failed":
    case "timed_out":
      return "fail";
    case "running":
      return "run";
    case "queued":
      return "queued";
    case "needs_input":
      return "you";
    default:
      return "stopped";
  }
}

/** The status logo of a kind (mockup `.logo`): ok green, a report blue ("you"), failed red, never run or waiting the quiet one. */
export function logoOf(kind: LastRunKind): LogoState {
  switch (kind) {
    case "rep":
    case "you":
      return "you";
    case "ok":
      return "ok";
    case "fail":
      return "bad";
    case "run":
      return "run";
    case "stopped":
      return "idle";
    default:
      return "queued";
  }
}

/** How a run is shown. With recovery on (`recovery`), a failure is recovering, asked about, or just a run that stopped: never red. */
export function runState(run: Pick<RoutineRun, "status" | "report" | "recovery"> | null | undefined, recovery = false, recovering = run?.recovery): { kind: LastRunKind; label: string | null } {
  if (recovering) return recovering.state === "asking" ? { kind: "you", label: "Waiting for your answer" } : { kind: "run", label: "Recovering" };
  const kind = lastRunKind(run);
  return recovery && kind === "fail" ? { kind: "stopped", label: "Didn’t finish" } : { kind, label: null };
}

// ---- words for time -------------------------------------------------------------------------------------------------------------------------------------------

/** "Today", "Yesterday", "Tomorrow", else the date: "Dec 14" (`short`) or "Fri 25 Dec" (`long`), in the system's locale. */
export function dayLabel(ms: number, now: number, style: "short" | "long" = "short", locale?: string): string {
  const days = calendarDaysFrom(now, ms);
  if (days === 0) return "Today";
  if (days === -1) return "Yesterday";
  if (days === 1) return "Tomorrow";
  const opts: Intl.DateTimeFormatOptions = style === "long" ? { weekday: "short", day: "numeric", month: "short" } : { day: "numeric", month: "short" };
  return new Intl.DateTimeFormat(locale, opts).format(new Date(ms));
}

/** "Mon 21 Dec 9:00", "Tomorrow 9:00". */
export const nextText = (ms: number, now: number, locale?: string): string => `${dayLabel(ms, now, "long", locale)} ${clockHM(ms)}`;

const WEEKDAYS = DOW_PLURAL.map((d) => d.slice(0, -1));

function listOf(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The cadence in words: "Every Monday at 9:00", "Every day at 9:00", "Monthly on the 7th at 9:00". A cron the schedule model can't word keeps the Routines page's own wording. */
export function cadenceWords(cron: string): string {
  const s = cronToSchedule(cron);
  const t = `${s.hour}:${String(s.minute).padStart(2, "0")}`;
  switch (s.kind) {
    case "hourly":
      return s.minute === 0 ? "Every hour" : `Every hour at :${String(s.minute).padStart(2, "0")}`;
    case "daily":
      return `Every day at ${t}`;
    case "weekdays":
      return `Every weekday at ${t}`;
    case "weekly":
      return `Every ${listOf([...s.days].sort((a, b) => (a || 7) - (b || 7)).map((d) => WEEKDAYS[d]))} at ${t}`;
    case "monthly":
      return `Monthly on the ${s.dom}${ordinal(s.dom)} at ${t}`;
    default:
      return yearly(cron) ?? cadenceText(cron);
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A cron with one fixed day and month ("0 10 25 12 *") is a yearly one: "Every year on 25 Dec at 10:00". Anything else the schedule model can't word is the Routines page's own wording. */
function yearly(cron: string): string | null {
  const m = /^(\d{1,2}) (\d{1,2}) (\d{1,2}) (\d{1,2}) \*$/.exec(cron.trim());
  if (!m) return null;
  const [minute, hour, dom, month] = m.slice(1).map(Number);
  if (month < 1 || month > 12 || dom < 1 || dom > 31 || hour > 23 || minute > 59) return null;
  return `Every year on ${dom} ${MONTHS[month - 1]} at ${hour}:${String(minute).padStart(2, "0")}`;
}

/** The box's sentence for what a schedule tells you (the Notify setting). */
export function tellsYou(n: RoutineNotify): string {
  switch (n) {
    case "always":
      return "tells you after every run";
    case "failures":
      return "tells you only when a run fails";
    case "never":
      return "never tells you";
    default:
      return "tells you only when something changed";
  }
}

// ---- the list ---------------------------------------------------------------------------------------------------------------------------------------------------

/** When a run happened: when it began (the mockup's "Today at 10:00" is the slot it ran in), or was queued. */
const at = (run: RoutineRun) => run.startedAt ?? run.queuedAt;

/** The last outcome in one phrase: "Today: 1 signup, 32 edits", "Dec 14: nothing to report", "Today: didn’t finish", "Not run yet". */
export function outcomePhrase(run: RoutineRun | null | undefined, now: number, locale?: string): string {
  if (!run) return "Not run yet";
  const day = dayLabel(at(run), now, "short", locale);
  switch (run.status) {
    case "running":
      return "Running now";
    case "queued":
      return "Waiting in line";
    case "needs_input":
      return "Waiting for your answer";
    case "failed":
    case "timed_out":
      return `${day}: didn’t finish`;
    case "cancelled":
      return `${day}: stopped`;
    case "skipped":
      return `${day}: skipped`;
    default: {
      // a report says what it found; a run with nothing to report says only that (its summary is on the schedule's own page)
      const said = run.report?.outcome === "findings" ? run.report.summary.trim() || run.report.title.trim() : "";
      return `${day}: ${said || "nothing to report"}`;
    }
  }
}

export type ScheduleRow = {
  id: string;
  name: string;
  project: string;
  kind: LastRunKind;
  logo: LogoState;
  /** "Every Monday at 9:00 · next Mon 21 Dec 9:00" */
  when: string;
  outcome: string;
  paused: boolean;
  inChat: boolean;
  /** When the newest unread run of this routine ended, or null when it has none. */
  unreadAt: number | null;
  /** That unread run, or null when it has none or the summary doesn't carry it. */
  unreadRunId: string | null;
};

export function scheduleRow(routine: Routine, lastRun: RoutineRun | null | undefined, now: number, locale?: string, unreadAt: number | null = null, unreadRunId: string | null = null, recovery = false): ScheduleRow {
  const inChat = routine.destination.type === "session";
  const paused = isPausedRoutine(routine);
  const recovering = routine.recovery ?? lastRun?.recovery;
  const { kind, label } = runState(lastRun, recovery, recovering);
  const stopped = label === "Didn’t finish" && lastRun != null;
  const cadence = cadenceWords(routine.cron);
  const when = inChat ? "Runs inside a chat" : paused ? `${cadence} · paused` : routine.nextRunAt != null ? `${cadence} · next ${nextText(routine.nextRunAt, now, locale)}` : cadence;
  return {
    id: routine.id,
    name: routine.name,
    project: projectLabel(routine),
    kind,
    // a paused routine is quiet whatever its last run said: it is not counted in the sidebar either
    logo: paused || inChat ? "idle" : logoOf(kind),
    when,
    outcome: recovering ? (label as string) : stopped ? `${dayLabel(at(lastRun as RoutineRun), now, "short", locale)}: stopped` : outcomePhrase(lastRun, now, locale),
    paused,
    inChat,
    unreadAt,
    unreadRunId,
  };
}

/** routineId → when its newest unread run ended: the box's `unreadBy`, else (a box that predates it) the unread runs it lists, newest first. */
function unreadTimes(summary: RoutinesSummary): Record<string, number> {
  if (summary.unreadBy) return summary.unreadBy;
  const out: Record<string, number> = {};
  for (const run of summary.findings) out[run.routineId] ??= run.endedAt ?? run.queuedAt;
  return out;
}

/** The newest unread run of a routine: from the unread runs the box lists (newest first, at most 20), else its last run when that is the unread one. */
function unreadRunOf(summary: RoutinesSummary, id: string, unreadAt: number | null): string | null {
  if (unreadAt == null) return null;
  const last = summary.lastRuns[id];
  return summary.findings.find((run) => run.routineId === id)?.id ?? (last?.endedAt === unreadAt ? last.id : null);
}

export function scheduleRows(summary: RoutinesSummary, now: number, locale?: string, recovery = false): ScheduleRow[] {
  const unread = unreadTimes(summary);
  return summary.routines.map((r) => scheduleRow(r, summary.lastRuns[r.id], now, locale, unread[r.id] ?? null, unreadRunOf(summary, r.id, unread[r.id] ?? null), recovery));
}

/** The routines with an unread run come first, the one with the newest unread run at the top; the rest keep the order they had (the project cards). */
export function splitUnread(rows: readonly ScheduleRow[]): { unread: ScheduleRow[]; rest: ScheduleRow[] } {
  const unread = rows.filter((r) => r.unreadAt != null).sort((a, b) => (b.unreadAt ?? 0) - (a.unreadAt ?? 0));
  return { unread, rest: rows.filter((r) => r.unreadAt == null) };
}

export type LastRunFilter = "rep" | "fail" | "ok";
export const LAST_RUN_CHIPS: ReadonlyArray<{ value: LastRunFilter; label: string }> = [
  { value: "rep", label: "Report ready" },
  { value: "fail", label: "Failed" },
  { value: "ok", label: "Nothing to report" },
];

export type ScheduleFilter = { project: string | null; last: LastRunFilter | null; /** What was typed in the search box: matches a routine's name or its project's. */ query?: string };

/** The projects that have a schedule, alphabetical, "No project" last: the Project row's chips. */
export function projectChips(rows: readonly ScheduleRow[]): string[] {
  return [...new Set(rows.map((r) => r.project))].sort((a, b) => (a === NO_PROJECT_LABEL ? 1 : b === NO_PROJECT_LABEL ? -1 : a.localeCompare(b, undefined, { sensitivity: "base" })));
}

/** A chosen project that no schedule has any more (the last one was deleted) applies nothing rather than leave an empty list with nothing selected. */
export function effectiveFilter(rows: readonly ScheduleRow[], f: ScheduleFilter): ScheduleFilter {
  return { ...f, project: f.project != null && rows.some((r) => r.project === f.project) ? f.project : null };
}

export function filterRows(rows: readonly ScheduleRow[], f: ScheduleFilter): ScheduleRow[] {
  const q = (f.query ?? "").trim().toLowerCase();
  return rows.filter(
    (r) => (f.project == null || r.project === f.project) && (f.last == null || r.kind === f.last) && (!q || r.name.toLowerCase().includes(q) || r.project.toLowerCase().includes(q)),
  );
}

/** One card per project, in the Project row's order. */
export function groupByProject(rows: readonly ScheduleRow[]): Array<{ project: string; rows: ScheduleRow[] }> {
  return projectChips(rows).map((project) => ({ project, rows: rows.filter((r) => r.project === project) }));
}

// ---- the detail ---------------------------------------------------------------------------------------------------------------------------------------------------

export function runLabel(run: Pick<RoutineRun, "status" | "report">): string {
  switch (run.status) {
    case "done":
      return run.report?.outcome === "findings" ? "Report ready" : "Nothing to report";
    case "failed":
      return "Failed";
    case "timed_out":
      return "Timed out";
    case "running":
      return "Running";
    case "queued":
      return "Waiting in line";
    case "needs_input":
      return "Needs you";
    case "cancelled":
      return "Stopped";
    default:
      return "Skipped";
  }
}

/** What the run found, or why it didn't finish: the line under its outcome. Empty when there is nothing to add. */
export function runDetail(run: RoutineRun): string {
  switch (run.status) {
    case "done":
      return run.report?.summary.trim() || (run.report?.outcome === "findings" ? run.report.title.trim() : "");
    case "failed":
    case "timed_out":
      return run.error ?? "The run didn’t finish.";
    case "needs_input":
      return run.question ?? "";
    case "skipped":
      return run.notes[0] ?? "";
    default:
      return "";
  }
}

export type RunRow = { id: string; kind: LastRunKind; logo: LogoState; when: string; label: string; detail: string; manual: boolean };

/** The runs of a schedule, newest first (the box lists them that way; a page that was joined to an older one is put in order too). */
export function runRows(runs: readonly RoutineRun[], now: number, locale?: string, recovery = false): RunRow[] {
  return [...runs].sort((a, b) => at(b) - at(a)).map((run) => {
    const { kind, label } = runState(run, recovery);
    const ms = at(run);
    return { id: run.id, kind, logo: logoOf(kind), when: `${dayLabel(ms, now, "long", locale)} at ${clockHM(ms)}`, label: label ?? runLabel(run), detail: runDetail(run), manual: run.trigger === "manual" };
  });
}

/** The line under the runs: when the next one is (not for a paused schedule or one that runs inside a chat). */
export function nextRunRow(routine: Routine, now: number, locale?: string): { when: string } | null {
  if (!routine.enabled || routine.destination.type === "session" || routine.nextRunAt == null) return null;
  return { when: `${dayLabel(routine.nextRunAt, now, "long", locale)} at ${clockHM(routine.nextRunAt)}` };
}

export const NEW_SCHEDULE_PROMPT = "Every Monday at 9, ";
