// Settings → Servers (#486): the words and rules of the page, pure. Design: docs/screens/servers/ (mockup.html wins on wording),
// as changed by docs/reviews/2026-12-26-dev-brief-own-servers-pr3.md.

import type { ServerBox, ServerRow, ServersList } from "../../shared/servers";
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
      return out("quiet", "Full", "New tasks go elsewhere until one of these ends.");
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

/** The box itself, the first row: it takes what no server takes. */
export function describeBox(box: ServerBox): { tone: PillTone; word: string; why: string } {
  return box.running >= box.places
    ? { tone: "quiet", word: "Full", why: "New tasks wait here until one of these ends, unless another server has room." }
    : { tone: "ok", word: "Ready", why: "Your chats run here, and tasks when no other server takes them." };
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
