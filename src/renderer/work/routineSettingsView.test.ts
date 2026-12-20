// What a routine's settings page decides, with worked examples from the mockup (`routines/settings.html`): the five repeats and the crons that are none of them, what counts as unsaved, the patch the box is
// sent, what stops a save, and the words under the schedule.

import { describe, expect, it } from "vitest";
import { pulseRoutine } from "./routineReportFixtures";
import { changedFields, cronOf, errorsOf, isTeamRoutine, listWords, liveRunOf, nextWords, parseTime, patchOf, repeatOf, switchRepeat, valuesOf, type SettingsValues } from "./routineSettingsView";

const base = (over: Partial<Parameters<typeof pulseRoutine>[0]> = {}, memory = "## Baselines\nsignups/day ≈ 3"): SettingsValues => valuesOf(pulseRoutine(over), memory);
const edit = (v: SettingsValues, over: Partial<SettingsValues>): SettingsValues => ({ ...v, ...over });

describe("the repeat of a cron", () => {
  it.each([
    ["0 9 * * *", { kind: "daily", time: "09:00" }],
    ["30 14 * * 1-5", { kind: "weekdays", time: "14:30" }],
    ["0 9 * * 1", { kind: "weekly", time: "09:00", dow: 1 }],
    ["15 8 7 * *", { kind: "monthly", time: "08:15", dom: 7 }],
  ])("%s is a preset", (cron, want) => {
    expect(repeatOf(cron)).toMatchObject(want);
  });

  it.each(["0 * * * *", "0 9 * * 1,3", "0 9 31 * *", "*/20 * * * *", "0 9 * * 1-3"])("%s is Custom, so opening the page and saving never rewrites it", (cron) => {
    const r = repeatOf(cron);
    expect(r.kind).toBe("custom");
    expect(cronOf(r)).toBe(cron);
  });

  it("a preset is turned back into the cron it means", () => {
    expect(cronOf({ kind: "weekdays", time: "09:00", dow: 1, dom: 1, cron: "" })).toBe("0 9 * * 1-5");
    expect(cronOf({ kind: "weekly", time: "17:05", dow: 5, dom: 1, cron: "" })).toBe("5 17 * * 5");
    expect(cronOf({ kind: "monthly", time: "09:00", dow: 1, dom: 28, cron: "" })).toBe("0 9 28 * *");
    expect(cronOf({ kind: "daily", time: "", dow: 1, dom: 1, cron: "" })).toBe("");
  });

  it("parses a time input's value", () => {
    expect(parseTime("09:00")).toEqual({ hour: 9, minute: 0 });
    expect(parseTime("")).toBeNull();
    expect(parseTime("25:00")).toBeNull();
  });
});

describe("choosing another repeat", () => {
  it("Custom starts from the cron the current repeat means, so nothing the person set is lost", () => {
    const weekdays = repeatOf("30 14 * * 1-5");
    expect(switchRepeat(weekdays, "custom")).toMatchObject({ kind: "custom", cron: "30 14 * * 1-5" });
  });
  it("back from a Custom cron that is a preset keeps its time and day; from one that is not, the time that was there", () => {
    const custom = { ...repeatOf("0 9 * * 1"), kind: "custom" as const, cron: "45 17 * * 5" };
    expect(switchRepeat(custom, "weekly")).toMatchObject({ kind: "weekly", time: "17:45", dow: 5 });
    const odd = { ...repeatOf("0 9 * * *"), kind: "custom" as const, cron: "0 9 * * 1,3", time: "08:30" };
    expect(switchRepeat(odd, "daily")).toMatchObject({ kind: "daily", time: "08:30" });
  });
  it("between presets the time stays", () => {
    expect(switchRepeat(repeatOf("15 8 * * *"), "weekdays")).toMatchObject({ kind: "weekdays", time: "08:15" });
  });
});

describe("what is unsaved", () => {
  it("nothing, until a field differs from the box's", () => {
    const b = base();
    expect(changedFields(b, b)).toEqual([]);
    expect(changedFields(b, edit(b, { prompt: b.prompt + "\n\nAlso flag the cap.", notify: "always" }))).toEqual(["prompt", "notify"]);
  });

  it("the fields come in the order of the page, whatever order they were edited in", () => {
    const b = base();
    expect(changedFields(b, edit(b, { memory: "x", prompt: "y", kind: "watch" }))).toEqual(["prompt", "kind", "memory"]);
  });

  it("choosing Custom for the cron the routine already has, or putting a time back, is not a change", () => {
    const b = base({ cron: "0 9 * * *" });
    expect(changedFields(b, edit(b, { repeat: { ...b.repeat, kind: "custom", cron: "0 9 * * *" } }))).toEqual([]);
    const moved = edit(b, { repeat: { ...b.repeat, time: "10:00" } });
    expect(changedFields(b, moved)).toEqual(["repeat"]);
    expect(changedFields(b, edit(moved, { repeat: { ...moved.repeat, time: "09:00" } }))).toEqual([]);
  });

  it("the model: Auto (none) against a named one, by provider and model", () => {
    const b = base({ model: null });
    expect(changedFields(b, edit(b, { model: { providerID: "anthropic", modelID: "sonnet" } }))).toEqual(["model"]);
    const named = base({ model: { providerID: "anthropic", modelID: "sonnet" } });
    expect(changedFields(named, edit(named, { model: { providerID: "anthropic", modelID: "sonnet" } }))).toEqual([]);
    expect(changedFields(named, edit(named, { model: null }))).toEqual(["model"]);
  });

  it("says them in words: one, two, three", () => {
    expect(listWords(["Instructions"])).toBe("Instructions");
    expect(listWords(["Instructions", "Memory"])).toBe("Instructions and Memory");
    expect(listWords(["Instructions", "Kind", "Memory"])).toBe("Instructions, Kind and Memory");
  });
});

describe("the patch the box is sent", () => {
  it("has the changed fields only, in the shape routines:update reads", () => {
    const b = base();
    const now = edit(b, { prompt: "New words", kind: "watch", notify: "never", rollUp: false, agent: "dev", access: "edit", memory: "kept", model: { providerID: "openai", modelID: "gpt-5" }, repeat: { ...b.repeat, kind: "weekdays" } });
    expect(patchOf(b, now)).toEqual({ prompt: "New words", kind: "watch", cron: "0 9 * * 1-5", notify: "never", rollUp: false, agent: "dev", access: "edit", memory: "kept", model: { providerID: "openai", modelID: "gpt-5" } });
  });

  it("an edit of one field leaves the others out", () => {
    const b = base();
    expect(patchOf(b, edit(b, { memory: "only this" }))).toEqual({ memory: "only this" });
  });

  it("Auto is sent as a null model, no agent as a null agent", () => {
    const b = base({ model: { providerID: "openai", modelID: "gpt-5" }, agent: "dev" });
    expect(patchOf(b, edit(b, { model: null, agent: null }))).toEqual({ model: null, agent: null });
  });
});

describe("what stops a save", () => {
  it("empty instructions (blank counts as empty)", () => {
    expect(errorsOf(edit(base(), { prompt: "  \n " })).prompt).toMatch(/Write what each run should do/);
    expect(errorsOf(base())).toEqual({});
  });

  it("a Custom cron with four parts, or that never fires", () => {
    const b = base();
    expect(errorsOf(edit(b, { repeat: { ...b.repeat, kind: "custom", cron: "0 9 * *" } })).repeat).toMatch(/Five parts are needed/);
    expect(errorsOf(edit(b, { repeat: { ...b.repeat, kind: "custom", cron: "0 9 30 2 *" } })).repeat).toMatch(/isn't a schedule the box can read/);
    expect(errorsOf(edit(b, { repeat: { ...b.repeat, kind: "custom", cron: "0 9 * * 1-5" } })).repeat).toBeUndefined();
  });

  it("a preset with its time cleared, a monthly day outside 1 to 28", () => {
    const b = base();
    expect(errorsOf(edit(b, { repeat: { ...b.repeat, time: "" } })).repeat).toBe("Pick the time of day.");
    expect(errorsOf(edit(b, { repeat: { ...b.repeat, kind: "monthly", dom: 31 } })).repeat).toBe("Pick a day from 1 to 28.");
  });
});

describe("the words under the schedule", () => {
  const NOW = new Date(2026, 11, 20, 13, 30).getTime();
  it("says how it repeats and when the next run is", () => {
    expect(nextWords("0 9 * * *", NOW)).toBe("Every day at 9:00. Next: Tomorrow at 9:00.");
    expect(nextWords("0 9 * * 1-5", NOW)).toMatch(/^Every weekday at 9:00\. Next: /);
  });
  it("says nothing for a schedule that isn't valid", () => {
    expect(nextWords("", NOW)).toBe("");
    expect(nextWords("0 9 * *", NOW)).toBe("");
  });
});

describe("which routines and runs", () => {
  it("a routine of the team's own is not a digest or a watch", () => {
    expect(isTeamRoutine({ kind: "agent-refresh" })).toBe(true);
    expect(isTeamRoutine({ kind: "fleet-checkup" })).toBe(true);
    expect(isTeamRoutine({ kind: "digest" })).toBe(false);
    expect(isTeamRoutine({ kind: "watch" })).toBe(false);
    expect(isTeamRoutine({})).toBe(false);
  });
  it("a run is going while it is running or waiting for you; the notice says since when", () => {
    expect(liveRunOf([{ status: "done", startedAt: 1 }])).toBeNull();
    expect(liveRunOf([{ status: "done", startedAt: 1 }, { status: "running", startedAt: 5 }])).toEqual({ startedAt: 5 });
    expect(liveRunOf([{ status: "needs_input", startedAt: 7 }])).toEqual({ startedAt: 7 });
    expect(liveRunOf([{ status: "queued", startedAt: null }])).toBeNull();
  });
});
