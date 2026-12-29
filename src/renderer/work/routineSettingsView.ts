// What a routine's settings page says and decides (work modes; mockup `docs/superpowers/specs/work-modes/routines/settings.html`): pure functions from the routine to the form's values, from the person's
// edits to the patch the box is sent, and the words around them. No React here (the `chatUtils` rule), so every rule is tested on its own.
//
// The page keeps `base` (what the box has) and the person's `edits` (what they changed since): the form shows `{ ...base, ...edits }`, a field is unsaved when its value differs from the box's, and a read
// that brings a newer `base` never touches an edit. Saving sends the changed fields only, so what you didn't touch is never overwritten (the last save of a field wins, as before).

import type { Routine, RoutineInput, RoutineKind, RoutineNotify } from "../../shared/routines";
import { clockHM, cronToSchedule, scheduleError, scheduleToCron, type Schedule } from "../routinesView";
import { nextCronRun } from "../chatUtils";
import { cadenceWords, dayLabel } from "./schedulesView";

/** The five repeats of the mockup. A cron that is none of them (hourly, several weekdays, a day past the 28th, anything else) is Custom, so opening and saving never rewrites it. */
export type RepeatKind = "daily" | "weekdays" | "weekly" | "monthly" | "custom";

export const REPEATS: ReadonlyArray<{ value: RepeatKind; label: string }> = [
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Every week" },
  { value: "monthly", label: "Every month" },
  { value: "custom", label: "Custom" },
];

export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export interface RepeatDraft {
  kind: RepeatKind;
  /** "09:00" (the value of a time input; "" while it is cleared). */
  time: string;
  /** Weekly: the day, Sunday = 0. */
  dow: number;
  /** Monthly: the day of the month, 1 to 28. */
  dom: number;
  /** Custom: the five-field cron as typed. */
  cron: string;
}

export interface SettingsValues {
  prompt: string;
  kind: RoutineKind;
  repeat: RepeatDraft;
  notify: RoutineNotify;
  rollUp: boolean;
  /** The slug of the agent that runs it; null = none, a general run. */
  agent: string | null;
  access: Routine["access"];
  /** null = none of its own: it runs on its agent's model. */
  model: Routine["model"];
  memory: string;
}

export type FieldKey = "prompt" | "kind" | "repeat" | "notify" | "rollUp" | "agent" | "access" | "model" | "memory";

/** The fields in the order of the page, and what the "Unsaved: …" line and the leave dialog call each. */
export const FIELDS: ReadonlyArray<{ key: FieldKey; label: string }> = [
  { key: "prompt", label: "Instructions" },
  { key: "kind", label: "Kind" },
  { key: "repeat", label: "Schedule" },
  { key: "notify", label: "Ping me" },
  { key: "rollUp", label: "Unread reports" },
  { key: "agent", label: "Agent" },
  { key: "model", label: "Model" },
  { key: "access", label: "What it may do" },
  { key: "memory", label: "Memory" },
];

const pad2 = (n: number) => String(n).padStart(2, "0");

export function repeatOf(cron: string): RepeatDraft {
  const s = cronToSchedule(cron);
  const time = `${pad2(s.hour)}:${pad2(s.minute)}`;
  const custom: RepeatDraft = { kind: "custom", time, dow: 1, dom: 1, cron: cron.trim() };
  switch (s.kind) {
    case "daily":
    case "weekdays":
      return { ...custom, kind: s.kind };
    case "weekly":
      return s.days.length === 1 ? { ...custom, kind: "weekly", dow: s.days[0] } : custom;
    case "monthly":
      return s.dom <= 28 ? { ...custom, kind: "monthly", dom: s.dom } : custom;
    default:
      return custom;
  }
}

/** "09:00" → hour and minute; null for anything else (a cleared time input). */
export function parseTime(text: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

/** The cron a repeat means (Custom: its text as typed). A preset with no valid time has none yet: "". */
export function cronOf(r: RepeatDraft): string {
  if (r.kind === "custom") return r.cron.trim();
  const t = parseTime(r.time);
  if (!t) return "";
  const s: Schedule = { kind: r.kind, hour: t.hour, minute: t.minute, days: [r.dow], dom: r.dom, cron: "" };
  return scheduleToCron(s);
}

/** Choosing another repeat: Custom starts from the cron the current one means; going back to a preset from a Custom cron that is one keeps its time, day and date. */
export function switchRepeat(cur: RepeatDraft, kind: RepeatKind): RepeatDraft {
  if (kind === cur.kind) return cur;
  if (kind === "custom") return { ...cur, kind, cron: cronOf(cur) || cur.cron };
  if (cur.kind === "custom") {
    const back = repeatOf(cur.cron);
    return back.kind === "custom" ? { ...cur, kind } : { ...cur, kind, time: back.time, dow: back.kind === "weekly" ? back.dow : cur.dow, dom: back.kind === "monthly" ? back.dom : cur.dom };
  }
  return { ...cur, kind };
}

export function valuesOf(routine: Routine, memory: string): SettingsValues {
  return {
    prompt: routine.prompt,
    kind: routine.kind === "watch" ? "watch" : "digest",
    repeat: repeatOf(routine.cron),
    notify: routine.notify,
    rollUp: routine.rollUp,
    agent: routine.agent,
    access: routine.access,
    model: routine.model,
    memory,
  };
}

const sameModel = (a: Routine["model"], b: Routine["model"]) => (a == null || b == null ? a == b : a.providerID === b.providerID && a.modelID === b.modelID && (a.variant ?? "") === (b.variant ?? ""));

/** Is this field different from what the box has? (A repeat is its cron: choosing Custom for the cron it already is changes nothing.) */
export function isChanged(key: FieldKey, base: SettingsValues, now: SettingsValues): boolean {
  switch (key) {
    case "repeat":
      return cronOf(base.repeat) !== cronOf(now.repeat);
    case "model":
      return !sameModel(base.model, now.model);
    default:
      return base[key] !== now[key];
  }
}

/** The fields the person changed, in the page's order. */
export function changedFields(base: SettingsValues, now: SettingsValues): FieldKey[] {
  return FIELDS.filter((f) => isChanged(f.key, base, now)).map((f) => f.key);
}

export const labelOf = (key: FieldKey): string => FIELDS.find((f) => f.key === key)?.label ?? key;

/** "Instructions", "Instructions and Memory", "Instructions, Kind and Memory". */
export function listWords(labels: readonly string[]): string {
  return labels.length < 2 ? (labels[0] ?? "") : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** What the box is sent: the changed fields only, in the shape `routines:update` reads. */
export function patchOf(base: SettingsValues, now: SettingsValues): Partial<RoutineInput> {
  const patch: Partial<RoutineInput> = {};
  for (const key of changedFields(base, now)) {
    switch (key) {
      case "repeat":
        patch.cron = cronOf(now.repeat);
        break;
      case "model":
        patch.model = now.model;
        break;
      default:
        (patch as Record<string, unknown>)[key] = now[key];
    }
  }
  return patch;
}

export type SettingsErrors = { prompt?: string; repeat?: string };

export const PROMPT_ERROR = "Write what each run should do. A routine with no instructions can't run.";
export const CRON_ERROR = "This isn't a schedule the box can read. Five parts are needed, for example 0 9 * * 1-5 (weekdays at 9:00).";

/** What stops a save: empty instructions, a Custom cron the box can't read, a preset with no time or a day outside 1 to 28. */
export function errorsOf(now: SettingsValues): SettingsErrors {
  const out: SettingsErrors = {};
  if (now.prompt.trim() === "") out.prompt = PROMPT_ERROR;
  const r = now.repeat;
  if (r.kind === "custom") {
    if (scheduleError({ kind: "custom", minute: 0, hour: 0, days: [], dom: 1, cron: r.cron })) out.repeat = CRON_ERROR;
  } else if (parseTime(r.time) == null) {
    out.repeat = "Pick the time of day.";
  } else if (r.kind === "monthly" && !(Number.isInteger(r.dom) && r.dom >= 1 && r.dom <= 28)) {
    out.repeat = "Pick a day from 1 to 28.";
  }
  return out;
}

/** The line under the repeat: how it runs and when the next run is ("Every day at 9:00. Next: Tomorrow at 9:00."). Nothing while the schedule is not valid. */
export function nextWords(cron: string, now: number): string {
  if (cron === "") return "";
  const next = nextCronRun(cron, now);
  if (next == null) return "";
  return `${cadenceWords(cron)}. Next: ${dayLabel(next, now, "long")} at ${clockHM(next)}.`;
}

export const NOTIFY_CHOICES: ReadonlyArray<{ value: RoutineNotify; title: string; help: (kind: RoutineKind) => string }> = [
  { value: "findings", title: "When there's news", help: () => "Manta decides if it's worth a ping." },
  { value: "always", title: "On every run", help: () => "Even when there's nothing new." },
  { value: "failures", title: "Only when a run fails", help: () => "Reports still arrive in Ready, without a ping." },
  { value: "never", title: "Never", help: () => "Reports arrive quietly; read them here." },
];

/** A routine of the team's own (the agents engine's refresh and check-up): the box lets its schedule and its switch change, nothing else. */
export const isTeamRoutine = (routine: Pick<Routine, "kind">): boolean => routine.kind != null && routine.kind !== "digest" && routine.kind !== "watch";

/** The run that is going now (the box lists the newest runs first), if any: what the notice at the top of the page says. */
export function liveRunOf(runs: ReadonlyArray<{ status: string; startedAt: number | null }>): { startedAt: number } | null {
  const run = runs.find((r) => (r.status === "running" || r.status === "needs_input") && r.startedAt != null);
  return run ? { startedAt: run.startedAt as number } : null;
}

/** The Model button's words: the routine's own model by name (saying so when the box no longer lists it), else whose it runs on. */
export function routineModelLabel(model: Routine["model"], agentName: string | null, models: ReadonlyArray<{ providerID: string; id: string; name: string }> | null): string {
  if (!model) return agentName ? `${agentName}'s model` : "Model not set";
  const found = models?.find((m) => m.providerID === model.providerID && m.id === model.modelID);
  const name = found?.name ?? model.modelID;
  const variant = model.variant ? ` · ${model.variant}` : "";
  return `${name}${variant}${!found && models?.length ? " · unavailable" : ""}`;
}
