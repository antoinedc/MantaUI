// Settings → Servers: the words of each state row (docs/screens/servers/contract.md, "States and wording", as changed by the PR 3 brief)
// and the follow table of the Add panel.

import { describe, expect, it } from "vitest";
import type { ServerRow, ServersList } from "../../shared/servers";
import { canRemove, describeServer, doneText, follow, serverReadings, serverTime, type Watch } from "./serversView";

const NOW = new Date(2026, 11, 24, 15, 0).getTime();
const AT_1402 = new Date(2026, 11, 24, 14, 2).getTime();
const EARLIER = new Date(2026, 11, 22, 9, 41).getTime();

const row = (over: Partial<ServerRow> = {}): ServerRow => ({
  id: "a", name: "alpha", addedAt: AT_1402, addId: null, state: "ready", running: 0, places: 10, cpuPct: 12, memUsedPct: 31, diskFreeGb: 182, unsaved: [], ...over,
});
const said = (over: Partial<ServerRow>) => {
  const d = describeServer(row(over), NOW);
  return [d.tone, d.word, d.why];
};

describe("serverTime", () => {
  it("is the clock alone today and adds the day otherwise", () => {
    expect(serverTime(AT_1402, NOW, "en-GB")).toBe("14:02");
    expect(serverTime(EARLIER, NOW, "en-GB")).toBe("22 Dec, 09:41");
  });
});

describe("describeServer: each row of the state table", () => {
  const t = serverTime(AT_1402, NOW);
  const until = serverTime(AT_1402 + 600_000, NOW);
  const table: [string, Partial<ServerRow>, [string, string, string]][] = [
    ["ready", {}, ["ok", "Ready", ""]],
    ["ready, update failed", { reason: "update_failed" }, ["ok", "Ready", "The last update didn’t work. It keeps running the previous version, and Manta tries again by itself."]],
    ["full", { state: "full" }, ["quiet", "Full", "New tasks go elsewhere until one of these ends."]],
    ["preparing", { state: "preparing" }, ["run", "Preparing", "Copying a project to it. It takes tasks when that’s done."]],
    ["reconnecting", { state: "reconnecting" }, ["run", "Reconnecting", "Your box just restarted. New tasks go elsewhere until this server calls it."]],
    ["updating with tasks", { state: "updating", running: 2 }, ["run", "Updating", "Its running tasks go on. New ones go elsewhere until it’s done."]],
    ["updating, idle", { state: "updating" }, ["run", "Updating", "New tasks go elsewhere until it’s done."]],
    ["removing with tasks", { state: "removing", running: 2 }, ["run", "Removing", "Finishing 2 tasks, then Manta cleans it up."]],
    ["removing, idle", { state: "removing" }, ["run", "Removing", "Cleaning up."]],
    ["removing, silent", { state: "removing", since: AT_1402 }, ["danger", "Removing", `No contact since ${t}, so it isn’t cleaned up yet. Wait for it to come back, or remove it now and clean it up by hand.`]],
    ["unreachable with tasks", { state: "unreachable", since: AT_1402, until: AT_1402 + 600_000, running: 2 }, ["danger", `No contact since ${t}`, `If it isn’t back by ${until}, its 2 tasks are stopped and your chat is told. Check that it’s on and online. If it is, run a new Add server command on it to repair the connection.`]],
    ["unreachable with one task", { state: "unreachable", since: AT_1402, until: AT_1402 + 600_000, running: 1 }, ["danger", `No contact since ${t}`, `If it isn’t back by ${until}, its task is stopped and your chat is told. Check that it’s on and online. If it is, run a new Add server command on it to repair the connection.`]],
    ["unreachable, idle", { state: "unreachable", since: AT_1402 }, ["danger", `No contact since ${t}`, "New tasks go elsewhere. Check that it’s on and online. If it is, run a new Add server command on it to repair the connection."]],
    ["low memory", { state: "unused", reason: "low_memory" }, ["warn", "Low on memory", "Less than 1 GB is free. It takes new tasks again when there’s more."]],
    ["low disk", { state: "unused", reason: "low_disk" }, ["warn", "Low on disk", "It needs 10 GB free to take new tasks. Free up some space on it."]],
    ["starts failed", { state: "unused", reason: "starts_failed", until: AT_1402 }, ["warn", "Tasks didn’t start", `The last two couldn’t start here and went elsewhere. Manta tries this server again at ${t}.`]],
    ["not isolated", { state: "unused", reason: "not_isolated" }, ["danger", "Not safe for tasks", "It no longer keeps tasks away from your files and private network, so it runs none. Restart it to check again, or remove it."]],
    ["clean failed", { state: "unused", reason: "clean_failed" }, ["danger", "Not removed", "Manta couldn’t clean it up. It gets no tasks. Try Remove again."]],
    ["an unknown reason", { state: "unused", reason: "too_old" as ServerRow["reason"] }, ["warn", "Not taking tasks", "New tasks go elsewhere."]],
  ];
  it.each(table)("%s", (_name, over, want) => {
    expect(said(over)).toEqual(want);
  });

  it("offers Remove in every state except reconnecting and a removal in contact", () => {
    for (const [, over] of table) {
      const s = row(over);
      expect(canRemove(s), `${s.state} ${s.since}`).toBe(!(s.state === "reconnecting" || (s.state === "removing" && s.since === undefined)));
    }
  });
});

describe("serverReadings", () => {
  it("shows the whole line", () => {
    expect(serverReadings(row({ running: 2, cpuPct: 25, memUsedPct: 38 }))).toEqual(["2 of 10 tasks running", "Processor 25% used", "Memory 38% used", "182 GB disk free"]);
  });
  it("leaves unknown numbers out, and says so on a ready server with none", () => {
    const unknown = { places: null, cpuPct: null, memUsedPct: null, diskFreeGb: null };
    expect(serverReadings(row({ ...unknown, running: 1 }))).toEqual(["1 task running"]);
    expect(serverReadings(row({ ...unknown }))).toEqual(["No readings yet"]);
    expect(serverReadings(row({ ...unknown, state: "reconnecting" }))).toEqual([]);
    expect(serverReadings(row({ cpuPct: null, running: 0 }))).toEqual(["0 of 10 tasks running", "Memory 31% used", "182 GB disk free"]);
  });
  it("shows only the tasks running with no contact", () => {
    expect(serverReadings(row({ state: "unreachable", since: AT_1402, running: 2 }))).toEqual(["2 tasks running"]);
  });
});

describe("follow: the Add panel's table", () => {
  const list = (over: Partial<ServersList> = {}): ServersList => ({ canAdd: true, servers: [], adding: [], box: { name: "my-box", running: 0, places: 4, cpuPct: null, memUsedPct: null, diskFreeGb: null }, ...over });
  const watch = (over: Partial<Watch> = {}): Watch => ({ addId: "x", expiresAt: 0, knownIds: new Set(), seen: null, ...over });

  it("waits, then is setting up, then added", () => {
    expect(follow(watch(), list())).toEqual({ kind: "waiting" });
    expect(follow(watch(), list({ adding: [{ addId: "x", name: "new", again: false }] }))).toEqual({ kind: "setting-up", name: "new", again: false });
    expect(follow(watch(), list({ servers: [row({ name: "new", addId: "x" })] }))).toEqual({ kind: "done", name: "new", again: false, unsafe: false, leaving: false });
  });
  it("says stopped when a join it saw is neither under way nor on a row", () => {
    expect(follow(watch({ seen: { name: "new", again: false } }), list())).toEqual({ kind: "stopped", name: "new" });
  });
  it("says nothing of a join a newer command took over", () => {
    expect(follow(watch({ seen: { name: "new", again: false } }), list({ adding: [{ addId: "y", name: "new", again: false }] }))).toEqual({ kind: "superseded" });
  });
  it("knows a repair from the rows it had, keeps repairing while the row is updating, and never says repaired when it is unsafe", () => {
    const known = watch({ knownIds: new Set(["a"]) });
    expect(follow(known, list({ servers: [row({ addId: "x", state: "updating" })] }))).toEqual({ kind: "setting-up", name: "alpha", again: true });
    const fine = follow(known, list({ servers: [row({ addId: "x" })] }));
    expect(fine.kind === "done" && doneText(fine)).toBe("alpha was already here. Its connection is repaired.");
    const unsafe = follow(known, list({ servers: [row({ addId: "x", state: "unused", reason: "not_isolated" })] }));
    expect(unsafe.kind === "done" && doneText(unsafe)).toBe("alpha is connected again, but it isn’t safe for tasks.");
    for (const removed of [row({ addId: "x", state: "removing" }), row({ addId: "x", state: "unused", reason: "clean_failed" })]) {
      const done = follow(known, list({ servers: [removed] }));
      expect(done.kind === "done" && doneText(done)).toBe("alpha is connected again, but you removed it, so it gets no tasks.");
    }
  });
});
