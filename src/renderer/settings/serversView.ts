// Settings → Servers (#486): the words and rules of the page, pure. Design: docs/screens/servers/ (mockup.html wins on wording),
// as changed by docs/reviews/2026-12-26-dev-brief-own-servers-pr3.md.

import type { Sandbox, ServerBox, ServerRow, ServersList } from "../../shared/servers";
import type { PillTone } from "../work/settingsParts";

/** The user's clock; the day is added when it isn't today. */
export function serverTime(ms: number, now: number, locale?: string): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString(locale ?? [], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  return `${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}, ${time}`;
}

export const tasks = (n: number): string => `${n} task${n === 1 ? "" : "s"}`;

/** The pill and the reason line of a row ("" = no line). */
export function describeServer(s: ServerRow, now: number): { tone: PillTone; word: string; why: string } {
  const at = (ms: number) => serverTime(ms, now);
  const out = (tone: PillTone, word: string, why = "") => ({ tone, word, why });
  switch (s.state) {
    case "ready":
      return out("ok", "Ready", s.reason === "update_failed" ? "The last update didn’t work. It keeps running the previous version, and Manta tries again by itself." : "");
    case "full":
      return out("quiet", "Full");
    case "preparing":
      return out("run", "Preparing", "Copying a project to it. It takes tasks when that’s done.");
    case "reconnecting":
      return out("run", "Reconnecting", "Your box just restarted. New tasks go elsewhere until this server calls it.");
    case "updating":
      return out("run", "Updating", s.running ? "Its running tasks go on. New ones go elsewhere until it’s done." : "New tasks go elsewhere until it’s done.");
    case "removing":
      return s.since === undefined
        ? out("run", "Removing", s.running ? `Finishing ${tasks(s.running)}, then Manta cleans it up.` : "Cleaning up.")
        : out("danger", "Removing", `No contact since ${at(s.since)}, so it isn’t cleaned up yet. Wait for it to come back, or remove it now and clean it up by hand.`);
    case "unreachable": {
      const its = s.running === 1 ? "its task is" : `its ${s.running} tasks are`;
      const next = s.running && s.until !== undefined ? `If it isn’t back by ${at(s.until)}, ${its} stopped and your chat is told. ` : "New tasks go elsewhere. ";
      return out(
        "danger",
        s.since === undefined ? "No contact" : `No contact since ${at(s.since)}`,
        `${next}Check that it’s on and online. If it is, run a new Add server command on it to repair the connection.`,
      );
    }
    case "unused":
      switch (s.reason) {
        case "low_memory":
          return out("warn", "Low on memory", "Less than 1 GB is free. It takes new tasks again when there’s more.");
        case "low_disk":
          return out("warn", "Low on disk", "It needs 10 GB free to take new tasks. Free up some space on it.");
        case "starts_failed":
          return out("warn", "Tasks didn’t start", `The last two couldn’t start here and went elsewhere. Manta tries this server again ${s.until === undefined ? "later" : `at ${at(s.until)}`}.`);
        case "not_isolated":
          return out("danger", "Not safe for tasks", "It no longer keeps tasks away from your files and private network, so it runs none. Restart it to check again, or remove it.");
        case "clean_failed":
          return out("danger", "Not removed", "Manta couldn’t clean it up. It gets no tasks. Try Remove again.");
      }
  }
  // (a state or a reason a newer box sends)
  return out("warn", "Not taking tasks", "New tasks go elsewhere.");
}

/** The readings line: what is unknown is left out, never shown as 0. With no contact, only the tasks running. */
export function serverReadings(s: Pick<ServerRow, "running" | "places" | "cpuPct" | "memUsedPct" | "diskFreeGb" | "since" | "state">): string[] {
  const running =
    s.since !== undefined || s.places === null ? (s.running ? `${tasks(s.running)} running` : null) : `${s.running} of ${tasks(s.places)} running`;
  const parts = [
    running,
    s.since === undefined && s.cpuPct !== null ? `Processor ${s.cpuPct}% used` : null,
    s.since === undefined && s.memUsedPct !== null ? `Memory ${s.memUsedPct}% used` : null,
    s.since === undefined && s.diskFreeGb !== null ? `${s.diskFreeGb} GB disk free` : null,
  ].filter((p): p is string => p !== null);
  return !parts.length && s.state === "ready" ? ["No readings yet"] : parts;
}

/** The line under a server whose memory allows fewer tasks than the user's number ("" = none). */
export function memoryLimitText({ maxTasks, memoryPlaces }: Pick<ServerRow, "maxTasks" | "memoryPlaces">): string {
  if (maxTasks == null || memoryPlaces == null || maxTasks <= memoryPlaces) return "";
  return `Its memory is enough for only ${tasks(memoryPlaces)} at once, so it runs no more than that.`;
}

/** The box itself, the first row: it takes what no server takes. */
export function describeBox(box: ServerBox): { tone: PillTone; word: string; why: string } {
  return box.running >= box.places ? { tone: "quiet", word: "Full", why: "" } : { tone: "ok", word: "Ready", why: "" };
}

export const canRemove = (s: ServerRow): boolean => s.state !== "reconnecting" && (s.state !== "removing" || s.since !== undefined);

/** An Add command the page made, followed until its server has called or its setup has stopped. */
export interface Watch {
  addId: string;
  expiresAt: number;
  /** The servers listed when the command was made: one of them calling with it was repaired. */
  knownIds: ReadonlySet<string>;
  /** The join, once the box has shown it under way. */
  seen: { name: string; again: boolean } | null;
}

export type Followed =
  | { kind: "waiting" }
  | { kind: "setting-up"; name: string; again: boolean }
  | { kind: "done"; name: string; again: boolean; unsafe: boolean; leaving: boolean }
  | { kind: "stopped"; name: string }
  /** A newer command is at work on the same server: nothing to tell. */
  | { kind: "superseded" };

/** Where a command stands, from the list's `adding` and the rows' `addId` (fix design 2026-12-25, decision 3). */
export function follow(watch: Watch, list: ServersList): Followed {
  const joining = list.adding.find((a) => a.addId === watch.addId);
  if (joining) return { kind: "setting-up", name: joining.name, again: joining.again };
  const row = list.servers.find((s) => s.addId === watch.addId);
  if (row) {
    const again = watch.seen?.again ?? watch.knownIds.has(row.id);
    // (after a repair the box checks the server again while it shows `updating`: it isn't repaired before that ends)
    if (again && row.state === "updating") return { kind: "setting-up", name: row.name, again };
    return { kind: "done", name: row.name, again, unsafe: again && row.reason === "not_isolated", leaving: again && (row.state === "removing" || row.reason === "clean_failed") };
  }
  if (!watch.seen) return { kind: "waiting" };
  const { name } = watch.seen;
  return list.adding.some((a) => a.name === name) ? { kind: "superseded" } : { kind: "stopped", name };
}

export function doneText(done: { name: string; again: boolean; unsafe: boolean; leaving: boolean }): string {
  // (a repair doesn’t take back a removal)
  if (done.leaving) return `${done.name} is connected again, but you removed it, so it gets no tasks.`;
  if (done.unsafe) return `${done.name} is connected again, but it isn’t safe for tasks.`;
  return done.again ? `${done.name} was already here. Its connection is repaired.` : `${done.name} was added.`;
}

export const WHY_NOT: Record<"macos" | "no_address", string> = {
  macos: "Your box runs on a Mac, and servers can’t be added to a Mac box yet.",
  no_address: "Servers can’t reach your box: it has no https or Tailscale address. Give it one, then come back here.",
};

/* ---- sandbox providers ----------------------------------------------------------------------------------------------------- */

const DAY_MS = 86_400_000;
const DAYS_SHOWN = 7;
const DAYS_KEPT = 30;

export const usd = (n: number): string => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const limitUsd = (n: number): string => (Number.isInteger(n) ? `$${n}` : usd(n));
export const agentHours = (h: number): string => `${h >= 10 || !h ? Math.round(h).toLocaleString("en-US") : h.toFixed(1)} h`;
/** Under one hour the figure says nothing. */
export const perHour = (cost: number, hours: number): string => (hours >= 1 ? usd(cost / hours) : "—");

/** The days of the ledger are UTC days. */
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const dayName = (day: string): string => `${Number(day.slice(8))} ${new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}`;

/** The pill and the state line ("" = no line). The secret's name in a line is drawn as code. */
export function describeSandbox(s: Sandbox, now: number): { tone: PillTone; word: string; why: string } {
  const out = (tone: PillTone, word: string, why = "") => ({ tone, word, why });
  const at = (ms: number | undefined) => (ms === undefined ? null : serverTime(ms, now));
  switch (s.state) {
    case "ready":
      return out("ok", "Ready");
    case "full":
      return out("quiet", "Full");
    case "daily_limit": {
      const nextDay = (Math.floor(now / DAY_MS) + 1) * DAY_MS;
      const starts = new Date(nextDay).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      return out("warn", "Daily limit reached", `The running tasks could use up today’s ${limitUsd(s.dailyUsd)}. New tasks go elsewhere for now. A new day starts at ${starts}.`);
    }
    case "account_full": {
      const next = at(s.until);
      return out("warn", "Account limit reached", `${s.name} gives your account no more sandboxes. New tasks go elsewhere. Manta tries again ${next ? `at ${next}` : "later"}.`);
    }
    case "key_refused":
      return out("danger", "Key refused", `New tasks go elsewhere. ${s.keyFile ? "Replace the key in the file your box’s settings name." : `Save a working key in Settings → Secrets as ${s.secret}.`}`);
    case "unreachable": {
      const since = at(s.since);
      return out("danger", since ? `No contact since ${since}` : "No contact", "New tasks go elsewhere. Manta keeps trying.");
    }
    case "no_address":
      return out("warn", "Can’t be used", "Your key is saved, but your box has no public address that sandboxes can reach.");
    case "unknown":
      return out("warn", "Not known now", `Your box can’t read what ${s.name} is doing right now.`);
    case "switching":
      return out("run", "Changing key", "New tasks go elsewhere until the new key is in use.");
    case "off":
      if (s.why === "settings") return out("quiet", "Off", "Turned off in your box’s settings. Ask Manta to turn it on.");
      return out(
        "quiet",
        "Off",
        s.usage?.days.length
          ? `Save the key again in Settings → Secrets as ${s.secret} to turn it back on.`
          : `To turn it on, save your API key in Settings → Secrets as ${s.secret}. It starts with a limit of ${limitUsd(s.dailyUsd)} a day.`,
      );
  }
  // (a state a newer box sends)
  return out("warn", "Not taking tasks", "New tasks go elsewhere.");
}

export interface SandboxView {
  /** "8 of 16 tasks running" and, without a day table, today's spend against the limit. */
  readings: string[];
  /** The three figures; `"nothing"`: nothing has run yet; `null`: none to show. */
  figures: { cost: string; period: string; hours: string; perHour: string } | "nothing" | null;
  days: { label: string; cost: string; hours: string; perHour: string }[];
  unsaved: { heading: string; rows: { title: string; project: string; deletedOn: string }[]; keep: string } | null;
  /** The sandbox's size and price; "" for a panel that shows its state alone. */
  each: string;
}

/** The tasks Manta couldn’t save everything from by itself (null: none). Words: docs/superpowers/specs/2026-12-29-save-leftovers-from-machines.md. */
function unsavedView(s: Sandbox, now: number): SandboxView["unsaved"] {
  const { count, first } = s.unsaved;
  if (!count) return null;
  const one = count === 1;
  const more = count - first.length;
  const isToday = (ms: number) => new Date(ms).toDateString() === new Date(now).toDateString();
  // (off by a setting: no key is missing)
  const keep =
    s.state === "off" && s.why !== "settings"
      ? `Without the key, Manta can’t reach ${one ? "this sandbox" : "these sandboxes"}: what’s missing is deleted on ${one ? "that date" : "the date shown"}, unless you save the key again and ask Manta to continue the task first.`
      : `Manta couldn’t save everything from ${one ? "this task" : "these tasks"} by itself: what’s missing is deleted on ${one ? "that date" : "the date shown"}, unless you ask Manta to continue the task first.`;
  return {
    heading: `${tasks(count)} ended, but couldn’t be fully saved`,
    rows: first.map((r) => ({ title: r.title, project: r.project, deletedOn: `${isToday(r.deleteAt) ? "Today, " : ""}${serverTime(r.deleteAt, now)}` })),
    keep: `${more > 0 ? `${more} more later. ` : ""}${keep}`,
  };
}

export function sandboxView(s: Sandbox, now: number): SandboxView {
  const quiet = s.state === "off" || s.state === "no_address" || s.state === "unknown";
  const usage = s.usage;
  const today = utcDay(now);
  const total = (usage?.days ?? []).reduce((sum, d) => ({ usd: sum.usd + d.usd, hours: sum.hours + d.hours }), { usd: 0, hours: 0 });
  const first = usage ? utcDay(usage.from) : today;
  const month = utcDay(now - (DAYS_KEPT - 1) * DAY_MS);
  // (in use, 30 days with nothing in them are a figure; a younger ledger with nothing has not run)
  const history = !!usage && (total.usd > 0 || total.hours > 0 || (!quiet && first < month));

  const days: SandboxView["days"] = [];
  if (history && first < today) {
    const byDay = new Map(usage.days.map((d) => [d.day, d]));
    for (let n = 0; n < DAYS_SHOWN; n++) {
      const day = utcDay(now - n * DAY_MS);
      if (day < first) break;
      const { usd: cost, hours } = byDay.get(day) ?? { usd: 0, hours: 0 };
      const label = n ? dayName(day) : `Today${quiet ? "" : ` (limit ${limitUsd(s.dailyUsd)})`}`;
      days.push({ label, cost: usd(cost), hours: agentHours(hours), perHour: perHour(cost, hours) });
    }
  }

  const readings = quiet ? [] : [`${s.running} of ${s.maxRunning} tasks running`, ...(days.length ? [] : [`${usd(s.todayUsd)} of ${limitUsd(s.dailyUsd)} today`])];

  let figures: SandboxView["figures"] = null;
  if (history) {
    let period = "last 30 days";
    if (first === today) period = `since ${serverTime(usage.from, now)}${new Date(usage.from).toDateString() === new Date(now).toDateString() ? " today" : ""}`;
    else if (first > month) period = `since ${dayName(first)}`;
    figures = { cost: usd(total.usd), period, hours: agentHours(total.hours), perHour: perHour(total.usd, total.hours) };
  } else if (usage && s.state === "ready") figures = "nothing";

  const unsaved = unsavedView(s, now);

  const each = history || !quiet ? `Each sandbox: ${s.each.cores} cores, ${s.each.memoryGb} GB memory, about ${usd(s.each.hourUsd)} an hour. Costs are from list prices, not an invoice.` : "";
  return { readings, figures, days, unsaved, each };
}
