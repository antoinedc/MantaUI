// "Where sandbox time goes" (Settings → Servers): the words and figures of the report, pure. Design: docs/screens/servers/
// (time-report-mockup.html wins on wording).

import type { TimeKind, TimeSplit, TimeStep, TimeTask } from "../../shared/servers";
import { formatTimerDuration } from "../chatUtils";
import { agentHours } from "./serversView";

/** The five shown everywhere, in this order. "Other" is every kind that isn't one of the first four. */
export const PARTS = [
  { id: "tests", label: "Tests" },
  { id: "model", label: "Model" },
  { id: "git", label: "Git" },
  { id: "builds", label: "Builds" },
  { id: "other", label: "Other" },
] as const;
export type PartId = (typeof PARTS)[number]["id"];
export interface Part {
  id: PartId;
  label: string;
  ms: number;
  /** Of the whole, 0 to 100. */
  share: number;
}

export const totalOf = (split: TimeSplit): number => Object.values(split).reduce((a, b) => a + (b ?? 0), 0);

export function partsOf(split: TimeSplit): Part[] {
  const total = totalOf(split);
  const named = PARTS.slice(0, 4).map((p) => split[p.id as TimeKind] ?? 0);
  return PARTS.map((p, i) => {
    const ms = i < 4 ? named[i] : total - named.reduce((a, b) => a + b, 0);
    return { ...p, ms, share: total ? (100 * ms) / total : 0 };
  });
}

export const percent = (share: number): string => (share > 0 && share < 1 ? "<1%" : `${Math.round(share)}%`);
export const hours = (ms: number): string => agentHours(ms / 3_600_000);

export const biggest = (parts: Part[]): Part => parts.reduce((a, b) => (b.share > a.share ? b : a));
export const mostly = (split: TimeSplit): string => {
  const top = biggest(partsOf(split));
  return `${top.label} ${percent(top.share)}`;
};
export const splitLine = (split: TimeSplit): string =>
  partsOf(split)
    .filter((p) => p.share > 0)
    .sort((a, b) => b.share - a.share)
    .map((p) => `${p.label} ${percent(p.share)}`)
    .join(" · ");

const OTHER_NAMES: Record<string, { all: string; project: string }> = {
  commands: { all: "unsorted commands", project: "unsorted commands" },
  waiting: { all: "waiting", project: "waiting" },
  checks: { all: "type checks and lint", project: "type checks" },
  files: { all: "reading and editing files", project: "files" },
  installs: { all: "installs", project: "installs" },
  between: { all: "pauses between steps", project: "between steps" },
};
const NAMED = new Set<string>(PARTS.map((p) => p.id));
const listed = (words: string[]) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}` : words[0]);

/** "Other: …." → the line under the figures; null: there is nothing in Other. */
export function otherLine(split: TimeSplit, scope: "all" | "project"): string | null {
  const total = totalOf(split);
  const items = Object.entries(split)
    .filter(([kind, ms]) => !NAMED.has(kind) && ms > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([kind, ms]) => ({ name: OTHER_NAMES[kind]?.[scope] ?? "other kinds", share: (100 * ms) / total }));
  if (!items.length) return null;
  const small = items.filter((i) => i.share < 1).map((i) => i.name);
  const words = items.filter((i) => i.share >= 1).map((i) => `${i.name} ${percent(i.share)}`);
  if (small.length) words.push(`${listed(small)} under 1%${small.length > 1 ? " each" : ""}`);
  return `Other: ${words.join(", ")}.`;
}

export const sinceText = (since: number | null): string => {
  if (since === null) return "in the last 30 days";
  const d = new Date(since);
  return `since ${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}`;
};
export const summaryLine = (ms: number, tasks: number, since: number | null) => ({
  about: `About ${hours(ms)}`,
  rest: `of work in ${tasks.toLocaleString("en-US")} task${tasks === 1 ? "" : "s"} ${sinceText(since)}`,
});

const STEP_NAMES: Record<string, string> = {
  tests: "Tests",
  git: "Git",
  builds: "Build",
  checks: "Type checks and lint",
  installs: "Installing packages",
  waiting: "Waiting for something to finish",
  commands: "Unsorted commands",
  files: "Reading and editing files",
  model: "Model working",
  between: "Model working",
  pause: "Nothing recorded, not counted",
};
export const stepName = (kind: TimeStep["kind"]): string => STEP_NAMES[kind] ?? "Other";

const SHORT_NAMES: Record<string, string> = {
  tests: "tests",
  git: "git",
  builds: "build",
  checks: "type checks",
  installs: "installs",
  waiting: "waiting",
  commands: "unsorted commands",
  files: "files",
};
export const insideText = (inside: TimeSplit): string =>
  `with short commands: ${Object.entries(inside)
    .sort((a, b) => b[1] - a[1])
    .map(([kind, ms]) => `${SHORT_NAMES[kind] ?? "other"} ${formatTimerDuration(ms)}`)
    .join(", ")}`;

/** `at` is the box's clock, so a wrong clock on this side doesn't show. null: not running. */
export const runningLine = (task: Pick<TimeTask, "running" | "now">, at: number): string | null => {
  if (!task.running) return null;
  return task.now ? `${stepName(task.now.kind)}, running for ${formatTimerDuration(at - task.now.since)}` : "Running now";
};

/** Where a step's bar sits within its task, in percent. */
export function stepBar(step: { from: number; to: number }, task: { from: number; to: number }): { left: number; width: number } {
  const span = task.to - task.from;
  return span > 0 ? { left: (100 * (step.from - task.from)) / span, width: (100 * (step.to - step.from)) / span } : { left: 0, width: 0 };
}
