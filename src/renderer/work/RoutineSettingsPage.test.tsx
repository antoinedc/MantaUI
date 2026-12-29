// @vitest-environment jsdom
//
// A routine's settings page (mockup `routines/settings.html`): the sections in the user's order; a "Save changes" bar that is there only after an edit and sends only what changed; the Active switch that saves at
// once; what stops a save (marked on the field, focus on the first); a save the box refused keeps the edits; leaving with unsaved edits asks first; Delete asks with "Keep it" focused; the model picker lists Auto
// and the models the box approves; and the states: loading, couldn't load, paused, a run going, watch, custom schedule, a routine inside a chat (read-only), one of the team's own.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { Routine, RoutineDetail, RoutineRun } from "../../shared/routines";
import { pinDemoClock } from "../clock";
import { resetPackageAgentsForTest } from "../packageAgents";
import { runLeave } from "../shell/leaveGuard";
import { useStore } from "../store";
import { installDialogPolyfill, installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { buttonNamed, domOf, toastMessages } from "./conversationTestSupport";

const mocks = vi.hoisted(() => ({
  models: {
    current: [
      { providerID: "anthropic", id: "sonnet-5-5", name: "Sonnet 5.5" },
      { providerID: "anthropic", id: "opus-5-5", name: "Opus 5.5" },
      { providerID: "openai", id: "gpt-5", name: "GPT-5" },
    ] as Array<{ providerID: string; id: string; name: string }>,
  },
}));
// the model catalogue is a module-level cache: the page reads what this answers
vi.mock("../modelCatalog", () => ({ useModelCatalog: () => ({ models: mocks.models.current, defaultModel: null }) }));

import { RoutineSettingsPage } from "./RoutineSettingsPage";
import { pulseRoutine, pulseRuns } from "./routineReportFixtures";
import { SCHEDULES_NOW } from "./schedulesFixtures";

const PROMPT = "Use $ronda-pulse for everything since the last run.\n\nLead with anything new or broken.";
const MEMORY = "## Baselines\nsignups/day ≈ 3";
const SPECIALISTS = [
  { slug: "dev", name: "Dev", role: "specialist", description: "", isolation: "none", model: null, color: null, builtIn: true, useWhen: null, notFor: null, notice: null },
  { slug: "tech-lead", name: "Tech lead", role: "specialist", description: "", isolation: "none", model: null, color: null, builtIn: false, useWhen: null, notFor: null, notice: null },
  { slug: "manta", name: "Manta", role: "lead", description: "", isolation: "none", model: null, color: null, builtIn: true, useWhen: null, notFor: null, notice: null },
];
const PICKER = { supported: true as const, groups: [], locked: [], selectable: [], delegateGroups: [{ provider: "anthropic", keys: ["anthropic/sonnet-5-5"] }, { provider: "openai", keys: ["openai/gpt-5"] }], recents: [] };

let h: Harness | null = null;
beforeEach(() => {
  pinDemoClock(SCHEDULES_NOW);
  installDialogPolyfill();
  resetStore();
  resetPackageAgentsForTest();
  useStore.setState({ appToasts: [] });
});
afterEach(() => {
  h?.unmount();
  h = null;
});

const { q, qa } = domOf(() => h);
const press = async (el: Element | null | undefined) => {
  await act(async () => void (el as HTMLElement).click());
  await h!.flush();
};
const button = (name: RegExp | string, scope: ParentNode = h!.container) => buttonNamed(scope, name);
const toasts = toastMessages;
const setNative = (el: HTMLElement, value: string, event: "input" | "change" = "input") => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(event, { bubbles: true }));
  });
};
const type = (el: HTMLElement | null, text: string) => setNative(el!, text);
const prompt = () => q('textarea[name="prompt"]') as HTMLTextAreaElement;
const memory = () => q('textarea[name="memory"]') as HTMLTextAreaElement;
const radio = (name: string, value: string) => q(`input[type="radio"][name="${name}"][value="${value}"]`) as HTMLInputElement;
const bar = () => q('[aria-label="Unsaved changes"]');
// the model menu is a popover rendered through a portal, so its rows are in the document, not in the page's container
const options = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
const sectionHeads = () => qa("h2").map((e) => e.textContent);

type Over = {
  routine?: Partial<Routine>;
  memory?: string;
  runs?: RoutineRun[];
  get?: () => Promise<unknown>;
  update?: (id: string, patch: Record<string, unknown>) => Promise<unknown>;
  api?: Record<string, unknown>;
  absent?: string[];
  runCount?: number;
};

async function open(o: Over = {}) {
  const routine = pulseRoutine({ prompt: PROMPT, ...o.routine });
  const detail: RoutineDetail = { routine, memory: o.memory ?? MEMORY, runs: o.runs ?? pulseRuns(SCHEDULES_NOW).reverse(), hasMore: false, stats: { runCount: o.runCount ?? 53, firstRunAt: null, avgTokens: null } };
  const cb = { onBack: vi.fn(), onOpenSchedules: vi.fn(), onOpenSchedule: vi.fn(), onDeleted: vi.fn(), onChanged: vi.fn() };
  const { api, bus: _bus } = installMockApi(
    {
      agentsList: () => Promise.resolve(SPECIALISTS),
      modelsPicker: () => Promise.resolve(PICKER),
      routinesGet: o.get ?? (() => Promise.resolve(detail)),
      routinesUpdate: o.update ?? ((_id: string, patch: Record<string, unknown>) => Promise.resolve({ ...routine, ...patch })),
      routinesDelete: () => Promise.resolve({ deleted: true }),
      routinesMoveBack: () => Promise.resolve({ ...routine, destination: { type: "new-session" } }),
      ...o.api,
    },
    { absent: o.absent ?? [] },
  );
  void _bus;
  h = mount(<RoutineSettingsPage routineId={routine.id} backLabel="Report" {...cb} />);
  await h.flush();
  await h.flush();
  return { api, routine, detail, ...cb };
}

const lastPatch = (api: { calls: Record<string, unknown[][]> }) => api.calls.routinesUpdate.at(-1)![1];

describe("the page", () => {
  it("is in the user's order: Status, What it does, When it runs, What it tells you, Who runs it, What it remembers, then Delete set apart", async () => {
    await open();
    expect(sectionHeads()).toEqual(["Status", "What it does", "When it runs", "What it tells you", "Who runs it", "What it remembers", "Delete"]);
    expect(q("h1")!.textContent).toBe("Settings");
    expect(q(".wm-lede")!.textContent).toBe("Daily ronda pulse · Ronda. Changes apply from the next run.");
    expect(document.activeElement).toBe(q("h1"));
    const del = q(".wm-sec-del")!;
    expect(del.nextElementSibling).toBeNull(); // the last thing on the page
  });

  it("the top bar: ← Report, then Routines / the routine / Settings; each leads where it says", async () => {
    const m = await open();
    expect(q(".wm-back")!.textContent).toBe("Report");
    await press(q(".wm-back"));
    expect(m.onBack).toHaveBeenCalledTimes(1);
    const crumbs = q('[data-testid="wm-settings-crumbs"]')!;
    expect(crumbs.textContent).toBe("Routines/Daily ronda pulse/Settings");
    expect(crumbs.querySelector("b")!.getAttribute("aria-current")).toBe("page");
    await press(button("Routines", crumbs)!);
    await press(button("Daily ronda pulse", crumbs)!);
    expect([m.onOpenSchedules.mock.calls.length, m.onOpenSchedule.mock.calls.length]).toEqual([1, 1]);
  });

  it("shows what the box has, in every field", async () => {
    await open({ routine: { cron: "0 9 * * *", notify: "always", rollUp: false, agent: "dev", access: "edit", model: { providerID: "anthropic", modelID: "sonnet-5-5" }, kind: "watch" } });
    expect(prompt().value).toBe(PROMPT);
    expect(memory().value).toBe(MEMORY);
    expect(radio("kind", "watch").checked).toBe(true);
    expect(radio("repeat", "daily").checked).toBe(true);
    expect((q('input[name="time"]') as HTMLInputElement).value).toBe("09:00");
    expect(radio("notify", "always").checked).toBe(true);
    expect(radio("rollUp", "no").checked).toBe(true);
    expect((q('select[name="agent"]') as HTMLSelectElement).value).toBe("dev");
    expect(radio("access", "edit").checked).toBe(true);
    expect(button(/Sonnet 5\.5/)).toBeTruthy();
    expect(q(".wm-count")!.textContent).toBe(`${PROMPT.length} / 8,000`);
  });

  it("the agent list is the valid specialists, with None first (the lead is not a choice)", async () => {
    await open();
    expect([...(q('select[name="agent"]') as HTMLSelectElement).options].map((o) => o.textContent)).toEqual(["None: a general run", "Dev", "Tech lead"]);
  });
});

describe("saving", () => {
  it("there is no Save bar until something is changed", async () => {
    await open();
    expect(bar()).toBeNull();
    type(prompt(), PROMPT + " More.");
    expect(bar()).toBeTruthy();
  });

  it("Save changes sends the changed field only, says it applies from the next run, and the bar goes", async () => {
    const m = await open();
    type(prompt(), PROMPT + "\n\nAlso flag any signup that hit the 3-project cap.");
    expect(bar()!.textContent).toContain("Unsaved: Instructions");
    await press(button("Save changes"));
    expect(m.api.calls.routinesUpdate).toEqual([["rondapuls", { prompt: PROMPT + "\n\nAlso flag any signup that hit the 3-project cap." }]]);
    expect(bar()).toBeNull();
    expect(toasts()).toContain("Saved. Applies from the next run.");
    expect(prompt().value).toContain("3-project cap"); // what was saved stays on the page
    expect(m.onChanged).toHaveBeenCalled();
  });

  it("two edits are named together in the bar and both go in one save: Instructions and Memory, Kind and the model", async () => {
    const m = await open();
    type(memory(), MEMORY + "\n- new thing");
    type(prompt(), "New instructions");
    expect(bar()!.textContent).toContain("Unsaved: Instructions and Memory");
    await press(radio("kind", "watch"));
    expect(bar()!.textContent).toContain("Unsaved: Instructions, Kind and Memory");
    await press(button("Save changes"));
    expect(lastPatch(m.api)).toEqual({ prompt: "New instructions", kind: "watch", memory: MEMORY + "\n- new thing" });
  });

  it("each setting is sent as the box reads it: schedule as a cron, Ping me, Unread reports, agent, what it may do", async () => {
    const m = await open();
    await press(radio("repeat", "weekdays"));
    await press(radio("notify", "never"));
    await press(radio("rollUp", "no"));
    await press(radio("access", "edit"));
    setNative(q('select[name="agent"]')!, "tech-lead", "change");
    expect(bar()!.textContent).toContain("Unsaved: Schedule, Ping me, Unread reports, Agent and What it may do");
    await press(button("Save changes"));
    expect(lastPatch(m.api)).toEqual({ cron: "0 9 * * 1-5", notify: "never", rollUp: false, agent: "tech-lead", access: "edit" });
  });

  it("the schedule: a time, a weekday and a day of the month; the line under it says how it runs and when next", async () => {
    const m = await open();
    expect(q('[id$="-next"]')!.textContent).toBe("Every day at 9:00. Next: Tomorrow at 9:00.");
    setNative(q('input[name="time"]')!, "17:30");
    expect(q('[id$="-next"]')!.textContent).toBe("Every day at 17:30. Next: Today at 17:30.");
    await press(radio("repeat", "weekly"));
    setNative(q('select[name="dow"]')!, "5", "change");
    await press(button("Save changes"));
    expect(lastPatch(m.api)).toEqual({ cron: "30 17 * * 5" });
    await press(radio("repeat", "monthly"));
    setNative(q('input[name="dom"]')!, "15");
    await press(button("Save changes"));
    expect(lastPatch(m.api)).toEqual({ cron: "30 17 15 * *" });
  });

  it("Discard puts everything back and says so", async () => {
    const m = await open();
    type(prompt(), "Something else");
    await press(button("Discard"));
    expect(prompt().value).toBe(PROMPT);
    expect(bar()).toBeNull();
    expect(toasts()).toContain("Changes discarded.");
    expect(m.api.calls.routinesUpdate).toBeUndefined();
  });

  it("while it is saving the bar says so and cannot be pressed again", async () => {
    let finish: (v: unknown) => void = () => {};
    const m = await open({ update: () => new Promise((r) => (finish = r)) });
    type(prompt(), "Changed");
    await press(button("Save changes"));
    expect(bar()!.textContent).toContain("Saving…");
    expect((button("Saving…") as HTMLButtonElement).disabled).toBe(true);
    await press(button("Saving…"));
    expect(m.api.calls.routinesUpdate).toHaveLength(1);
    await act(async () => finish({ ...pulseRoutine(), prompt: "Changed" }));
    await h!.flush();
    expect(bar()).toBeNull();
  });

  it("a save the box refuses keeps every edit, says why, and Try again asks again", async () => {
    let fail = true;
    const m = await open({ update: (_id, patch) => (fail ? Promise.reject(new Error("Routines can run at most every 15 minutes")) : Promise.resolve({ ...pulseRoutine(), ...patch })) });
    type(prompt(), "Changed");
    type(memory(), "Changed memory");
    await press(button("Save changes"));
    expect(bar()!.textContent).toContain("Couldn’t save: Routines can run at most every 15 minutes. Your changes are still here.");
    expect(prompt().value).toBe("Changed");
    expect(memory().value).toBe("Changed memory");
    expect(toasts()).not.toContain("Saved. Applies from the next run.");
    fail = false;
    await press(button("Try again"));
    expect(m.api.calls.routinesUpdate).toHaveLength(2);
    expect(bar()).toBeNull();
    expect(toasts()).toContain("Saved. Applies from the next run.");
  });

  it("a reason that ends with a full stop does not double it", async () => {
    await open({ update: () => Promise.reject(new Error("The box didn’t answer.")) });
    type(prompt(), "Changed");
    await press(button("Save changes"));
    expect(bar()!.textContent).toContain("Couldn’t save: The box didn’t answer. Your changes are still here.");
  });

  it("an edit after a failed save clears the failure (what you see is what Save will send)", async () => {
    await open({ update: () => Promise.reject(new Error("boom")) });
    type(prompt(), "Changed");
    await press(button("Save changes"));
    expect(bar()!.textContent).toContain("Couldn’t save");
    type(prompt(), "Changed again");
    expect(bar()!.textContent).toContain("Unsaved: Instructions");
    expect(button("Save changes")).toBeTruthy();
  });

  it("a read of newer data (a run changed the memory) never overwrites what is being edited; what was not edited follows the box", async () => {
    let memoryNow = MEMORY;
    let hint: () => void = () => {};
    await open({ get: () => Promise.resolve({ routine: pulseRoutine({ prompt: PROMPT }), memory: memoryNow, runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } }), api: { onRoutinesUpdated: (cb: () => void) => ((hint = cb), () => {}) } });
    type(prompt(), "Mine");
    memoryNow = MEMORY + "\n- a run added this";
    vi.useFakeTimers();
    act(() => hint());
    await act(async () => void (await vi.advanceTimersByTimeAsync(300)));
    vi.useRealTimers();
    await h!.flush();
    expect(prompt().value).toBe("Mine");
    expect(memory().value).toBe(MEMORY + "\n- a run added this");
  });
});

describe("what stops a save", () => {
  it("empty instructions: Save is refused, the field is marked and has focus, and fixing it clears the mark", async () => {
    const m = await open();
    type(prompt(), "   ");
    await press(button("Save changes"));
    expect(m.api.calls.routinesUpdate).toBeUndefined();
    expect(prompt().getAttribute("aria-invalid")).toBe("true");
    expect(q('[id$="-perr"]')!.textContent).toMatch(/Write what each run should do/);
    expect(prompt().getAttribute("aria-describedby")).toBe(q('[id$="-perr"]')!.id);
    expect(q('[id$="-phelp"]')).toBeNull(); // the error takes the help's line: nothing below it moves
    expect(bar()!.textContent).toContain("Fix the thing marked above to save.");
    expect(document.activeElement).toBe(prompt());
    type(prompt(), "Back again");
    expect(prompt().getAttribute("aria-invalid")).toBe("false");
    expect(q('[id$="-perr"]')).toBeNull();
    expect(q('[id$="-phelp"]')!.textContent).toContain("Every run starts from these words.");
    expect(bar()!.textContent).toContain("Unsaved: Instructions");
  });

  it("is not marked while it is still empty and untouched; leaving the field marks it", async () => {
    await open();
    type(prompt(), "");
    expect(prompt().getAttribute("aria-invalid")).toBe("false");
    act(() => void prompt().dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(prompt().getAttribute("aria-invalid")).toBe("true");
  });

  it("a custom schedule the box can't read: marked with the example, focus on the cron", async () => {
    const m = await open();
    await press(radio("repeat", "custom"));
    const cron = q('input[name="cron"]') as HTMLInputElement;
    expect(cron.value).toBe("0 9 * * *"); // starts from the cron it already was
    expect(bar()).toBeNull(); // choosing Custom for the same cron changes nothing
    type(cron, "0 9 * *");
    await press(button("Save changes"));
    expect(m.api.calls.routinesUpdate).toBeUndefined();
    expect(cron.getAttribute("aria-invalid")).toBe("true");
    expect(q('[id$="-rerr"]')!.textContent).toMatch(/Five parts are needed, for example 0 9 \* \* 1-5/);
    expect(document.activeElement).toBe(cron);
    type(cron, "0 9 * * 1-5");
    expect(q('[id$="-rerr"]')).toBeNull();
    expect(q('[id$="-next"]')!.textContent).toMatch(/^Every weekday at 9:00\. Next: /);
    await press(button("Save changes"));
    expect(lastPatch(m.api)).toEqual({ cron: "0 9 * * 1-5" });
  });

  it("choosing another repeat clears a failed save's message and a mark that no longer applies, as editing a field of the schedule does", async () => {
    await open({ update: () => Promise.reject(new Error("boom")) });
    await press(radio("repeat", "custom"));
    type(q('input[name="cron"]'), "0 9 * *");
    await press(button("Save changes"));
    expect(q('[id$="-rerr"]')).toBeTruthy();
    // a failed save's message goes at once when the repeat is chosen again, and the mark with it (Every day has nothing wrong)
    await press(radio("repeat", "daily"));
    expect(q('[id$="-rerr"]')).toBeNull();
    expect((q('input[name="time"]') as HTMLInputElement).getAttribute("aria-invalid")).toBe("false");
    type(prompt(), "Changed");
    await press(button("Save changes"));
    expect(bar()!.textContent).toContain("Couldn’t save: boom");
    await press(radio("repeat", "weekdays"));
    expect(bar()!.textContent).toContain("Unsaved: Instructions and Schedule");
    expect(bar()!.textContent).not.toContain("Couldn’t save");
  });

  it("the day of the month is linked to its error line, like the other fields of the schedule", async () => {
    await open();
    await press(radio("repeat", "monthly"));
    const dom = q('input[name="dom"]') as HTMLInputElement;
    expect(dom.getAttribute("aria-describedby")).toBe(q('[id$="-next"]')!.id);
    setNative(dom, "31");
    act(() => void dom.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(dom.getAttribute("aria-invalid")).toBe("true");
    expect(q('[id$="-rerr"]')!.textContent).toBe("Pick a day from 1 to 28.");
    expect(dom.getAttribute("aria-describedby")).toBe(q('[id$="-rerr"]')!.id);
  });

  it("two things wrong are both marked and counted", async () => {
    await open();
    type(prompt(), "");
    await press(radio("repeat", "custom"));
    type(q('input[name="cron"]'), "nonsense");
    await press(button("Save changes"));
    expect(bar()!.textContent).toContain("Fix the 2 things marked above to save.");
    expect(document.activeElement).toBe(prompt()); // the first in the page's order
  });
});

describe("Active", () => {
  it("saves at once, with nothing else changed or asked: no Save bar, just the box's answer", async () => {
    let enabled = true;
    const m = await open({
      get: () => Promise.resolve({ routine: pulseRoutine({ prompt: PROMPT, enabled }), memory: MEMORY, runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } }),
      update: (_id, patch) => ((enabled = patch.enabled as boolean), Promise.resolve(pulseRoutine({ enabled }))),
    });
    const sw = () => q('input[role="switch"]') as HTMLInputElement;
    expect(sw().checked).toBe(true);
    expect(q("small")!.textContent).toMatch(/^Every day at 9:00/);
    await press(sw());
    expect(m.api.calls.routinesUpdate).toEqual([["rondapuls", { enabled: false }]]);
    await h!.flush();
    expect(sw().checked).toBe(false);
    expect(bar()).toBeNull();
    expect(q(".wm-srowf .wm-t1")!.textContent).toBe("Paused");
    expect(q(".wm-srowf small")!.textContent).toBe("Nothing runs until you switch it back on.");
  });

  it("it does not touch an edit in progress, and an edit does not switch it", async () => {
    const m = await open({ update: (_id, patch) => Promise.resolve({ ...pulseRoutine(), ...patch }) });
    type(prompt(), "Mine");
    await press(q('input[role="switch"]'));
    expect(m.api.calls.routinesUpdate).toEqual([["rondapuls", { enabled: false }]]);
    expect(prompt().value).toBe("Mine");
    expect(bar()!.textContent).toContain("Unsaved: Instructions");
  });

  it("when the box refuses, the switch stays as it was and the person is told why", async () => {
    await open({ update: () => Promise.reject(new Error("the store is locked")) });
    await press(q('input[role="switch"]'));
    expect((q('input[role="switch"]') as HTMLInputElement).checked).toBe(true);
    expect(toasts().join(" ")).toMatch(/Couldn't switch off Daily ronda pulse — the store is locked/);
  });
});

describe("Kind", () => {
  it("Digest or Watch; \"When there's news\" leaves the ping to Manta under both", async () => {
    const m = await open();
    expect(radio("kind", "digest").checked).toBe(true);
    expect(radio("notify", "findings").closest("label")!.textContent).toContain("Manta decides if it's worth a ping.");
    await press(radio("kind", "watch"));
    expect(radio("notify", "findings").closest("label")!.textContent).toContain("Manta decides if it's worth a ping.");
    expect(bar()!.textContent).toContain("Unsaved: Kind");
    await press(button("Save changes"));
    expect(lastPatch(m.api)).toEqual({ kind: "watch" });
  });
});

describe("the model", () => {
  it("lists the models the box approves, no others and no Auto; the box's own pick of a model is saved as provider and model", async () => {
    const m = await open();
    expect(button(/^Model not set/)).toBeTruthy(); // the routine names none
    await press(q('button[aria-haspopup="listbox"]'));
    const rows = options().map((o) => o.textContent ?? "");
    expect(rows.some((t) => t.startsWith("Auto"))).toBe(false);
    expect(rows.some((t) => t.includes("Sonnet 5.5"))).toBe(true);
    expect(rows.some((t) => t.includes("GPT-5"))).toBe(true);
    expect(rows.some((t) => t.includes("Opus 5.5"))).toBe(false); // in the catalogue, not approved by the box
    await press(options().find((o) => o.textContent?.includes("Sonnet 5.5")));
    expect(q('button[aria-haspopup="listbox"]')!.textContent).toContain("Sonnet 5.5");
    expect(bar()!.textContent).toContain("Unsaved: Model");
    await press(button("Save changes"));
    expect(lastPatch(m.api)).toEqual({ model: { providerID: "anthropic", modelID: "sonnet-5-5" } });
  });

  it("a routine with an agent and no model of its own reads \"{agent}'s model\"", async () => {
    await open({ routine: { agent: "dev" } });
    expect(q('button[aria-haspopup="listbox"]')!.textContent).toContain("Dev's model");
  });

  it("a routine with an agent and its own model can go back to the agent's; one with no agent has no such row", async () => {
    const own = { providerID: "anthropic", modelID: "sonnet-5-5" };
    const agents = SPECIALISTS.map((a) => (a.slug === "dev" ? { ...a, model: "openai/gpt-5" } : a));
    const m = await open({ routine: { agent: "dev", model: own }, api: { agentsList: () => Promise.resolve(agents) } });
    await press(q('button[aria-haspopup="listbox"]'));
    const row = options().find((o) => o.textContent?.startsWith("Dev's model"));
    expect(row!.textContent).toContain("GPT-5");
    await press(row);
    expect(q('button[aria-haspopup="listbox"]')!.textContent).toContain("Dev's model");
    await press(button("Save changes"));
    expect(lastPatch(m.api)).toEqual({ model: null });
    h!.unmount();
    await open({ routine: { agent: null, model: own } });
    await press(q('button[aria-haspopup="listbox"]'));
    expect(options().some((o) => /'s model/.test(o.textContent ?? ""))).toBe(false);
  });
});

describe("leaving with unsaved edits", () => {
  it("a move of the shell with nothing unsaved is not asked about", async () => {
    await open();
    const go = vi.fn();
    runLeave(go);
    expect(go).toHaveBeenCalledTimes(1);
    expect(q("dialog[open]")).toBeNull();
  });

  it("asks first, naming what is unsaved, with Keep editing focused; Keep editing stays, Discard changes goes", async () => {
    await open();
    type(prompt(), "Changed");
    type(memory(), "Changed too");
    const go = vi.fn();
    act(() => runLeave(go));
    const dlg = q("dialog[open]")!;
    expect(dlg.querySelector("h1")!.textContent).toBe("Leave without saving?");
    expect(dlg.textContent).toContain("Your changes to Instructions and Memory aren’t saved.");
    expect(go).not.toHaveBeenCalled();
    const [keep, discard] = [...dlg.querySelectorAll("button")];
    expect([keep.textContent, discard.textContent]).toEqual(["Keep editing", "Discard changes"]);
    expect(keep.hasAttribute("autofocus")).toBe(true);
    expect(document.activeElement).toBe(keep);
    await press(keep);
    expect(q("dialog[open]")).toBeNull();
    expect(go).not.toHaveBeenCalled();
    expect(prompt().value).toBe("Changed");
    act(() => runLeave(go));
    await press([...q("dialog[open]")!.querySelectorAll("button")][1]);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it("once it is saved there is nothing to ask about", async () => {
    await open();
    type(prompt(), "Changed");
    await press(button("Save changes"));
    const go = vi.fn();
    runLeave(go);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it("when the page is gone the guard goes with it", async () => {
    await open();
    type(prompt(), "Changed");
    h!.unmount();
    h = null;
    const go = vi.fn();
    runLeave(go);
    expect(go).toHaveBeenCalledTimes(1);
  });
});

describe("Delete", () => {
  it("is set apart at the bottom and asks first: Keep it is the focused answer, and nothing is deleted until the other is pressed", async () => {
    const m = await open({ runs: [pulseRuns(SCHEDULES_NOW)[0]] });
    await press(button("Delete…"));
    const dlg = q("dialog[open]")!;
    expect(dlg.querySelector("h1")!.textContent).toBe("Delete Daily ronda pulse?");
    expect(dlg.textContent).toContain("It stops for good. Its 53 runs, their reports and what it remembers are deleted. You can’t undo this.");
    expect(dlg.textContent).toContain("To stop it for a while instead, switch off Active.");
    expect(dlg.textContent).not.toContain("The run that is going now is stopped too.");
    const [keep, del] = [...dlg.querySelectorAll("button")];
    expect([keep.textContent, del.textContent]).toEqual(["Keep it", "Delete routine"]);
    expect(keep.hasAttribute("autofocus")).toBe(true);
    expect(document.activeElement).toBe(keep);
    await press(keep);
    expect(q("dialog[open]")).toBeNull();
    expect(m.api.calls.routinesDelete).toBeUndefined();
    expect(m.onDeleted).not.toHaveBeenCalled();
  });

  it("Delete routine deletes it, says so, and leaves for the list (unsaved edits go with it without asking)", async () => {
    const m = await open();
    type(prompt(), "Changed");
    await press(button("Delete…"));
    await press(button("Delete routine", q("dialog[open]")!));
    expect(m.api.calls.routinesDelete).toEqual([["rondapuls"]]);
    expect(toasts()).toContain("Deleted Daily ronda pulse.");
    expect(m.onDeleted).toHaveBeenCalledTimes(1);
    const go = vi.fn();
    runLeave(go);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it("says that the run going now is stopped too", async () => {
    await open({ runs: [{ ...pulseRuns(SCHEDULES_NOW)[5], status: "running", startedAt: SCHEDULES_NOW - 60_000, endedAt: null }] });
    await press(button("Delete…"));
    expect(q("dialog[open]")!.textContent).toContain("The run that is going now is stopped too.");
  });

  it("a refusal is said with its reason, and the routine stays", async () => {
    const m = await open({ api: { routinesDelete: () => Promise.reject(new Error("the store is locked")) } });
    await press(button("Delete…"));
    await press(button("Delete routine", q("dialog[open]")!));
    expect(toasts().join(" ")).toMatch(/Couldn't delete Daily ronda pulse — the store is locked/);
    expect(m.onDeleted).not.toHaveBeenCalled();
  });
});

describe("states", () => {
  it("loading: skeleton blocks under the title, no form, no Save bar", async () => {
    installMockApi({ routinesGet: () => new Promise(() => {}), agentsList: () => Promise.resolve([]) });
    h = mount(<RoutineSettingsPage routineId="rondapuls" backLabel="Report" onBack={() => {}} onOpenSchedules={() => {}} onOpenSchedule={() => {}} onDeleted={() => {}} onChanged={() => {}} />);
    await h.flush();
    expect(q("h1")!.textContent).toBe("Settings");
    expect(q('[aria-busy="true"]')!.getAttribute("aria-label")).toBe("Loading settings");
    expect(q("form")).toBeNull();
    expect(bar()).toBeNull();
    expect(q(".wm-back")).toBeTruthy(); // the way back is there while it loads
  });

  it("couldn't load: says so with Retry, which asks again; the way back stays", async () => {
    let fail = true;
    const detail = { routine: pulseRoutine({ prompt: PROMPT }), memory: MEMORY, runs: [], hasMore: false, stats: { runCount: 0, firstRunAt: null, avgTokens: null } };
    await open({ get: () => (fail ? Promise.reject(new Error("the box didn’t answer")) : Promise.resolve(detail)) });
    expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load this routine’s settings. the box didn’t answer");
    expect(q(".wm-back")).toBeTruthy();
    fail = false;
    await press(button("Retry"));
    expect(prompt().value).toBe(PROMPT);
  });

  it("paused: the status says so and what it takes", async () => {
    await open({ routine: { enabled: false, nextRunAt: null } });
    expect(q(".wm-srowf .wm-t1")!.textContent).toBe("Paused");
    expect((q('input[role="switch"]') as HTMLInputElement).checked).toBe(false);
  });

  it("a run in progress: what you change applies from the next run, and the memory may be updated when it ends", async () => {
    await open({ runs: [{ ...pulseRuns(SCHEDULES_NOW)[5], status: "running", startedAt: new Date(2026, 11, 20, 13, 30).getTime(), endedAt: null }] });
    const n = q(".wm-notice")!;
    expect(n.textContent).toContain("A run started at 13:30 and is still going.");
    expect(n.textContent).toContain("What you change applies from the next run. When this run ends it may update the memory.");
  });

  it("no notice when nothing is running", async () => {
    await open();
    expect(q(".wm-notice")).toBeNull();
  });

  it("when memory was last changed by a run it says which", async () => {
    await open({ routine: { memoryUpdatedByRunId: "pulse53" } });
    expect(q('[id$="-mhelp"]')!.textContent).toBe("Every run reads this first and updates it at the end. Last changed by run #53, Today at 9:02.");
  });

  it("a routine inside a chat is read-only: every control is off, there is no Save bar, and Move back is offered", async () => {
    const m = await open({ routine: { destination: { type: "session", sessionID: "ses_1", followupId: "f", enabledBeforeMove: true } } });
    expect(q(".wm-notice")!.textContent).toContain("This routine runs inside a chat, so its settings are read-only here.");
    const controls = qa("form input, form textarea, form select");
    expect(controls.length).toBeGreaterThan(10);
    expect(controls.every((c) => (c as HTMLInputElement).disabled)).toBe(true);
    expect((q('input[role="switch"]') as HTMLInputElement).disabled).toBe(true);
    expect((button("Delete…") as HTMLButtonElement).disabled).toBe(true);
    expect(bar()).toBeNull();
    await press(button("Move back to Routines"));
    expect(m.api.calls.routinesMoveBack).toEqual([["rondapuls"]]);
    expect(m.onChanged).toHaveBeenCalled();
  });

  it("…and where the box can't move it back there is no Move back, and the notice doesn't promise it", async () => {
    await open({ routine: { destination: { type: "session", sessionID: "ses_1", followupId: "f", enabledBeforeMove: true } }, absent: ["routinesMoveBack"] });
    expect(button("Move back to Routines")).toBeUndefined();
    expect(q(".wm-notice")!.textContent).not.toContain("Move it back");
  });

  it("a failed move back is said and the page stays read-only", async () => {
    await open({ routine: { destination: { type: "session", sessionID: "ses_1", followupId: "f", enabledBeforeMove: true } }, api: { routinesMoveBack: () => Promise.reject(new Error("a run is going")) } });
    await press(button("Move back to Routines"));
    expect(toasts().join(" ")).toMatch(/Couldn't move it back to Routines — a run is going/);
    expect(q(".wm-notice")).toBeTruthy();
  });

  it("one of the team's own routines: only the schedule is editable, and it can't be deleted", async () => {
    await open({ routine: { kind: "agent-refresh" } });
    expect(q(".wm-notice")!.textContent).toContain("This is one of the team’s own routines. Only its schedule and the Active switch can be changed.");
    expect(prompt().disabled).toBe(true);
    expect(radio("notify", "always").disabled).toBe(true);
    expect(radio("repeat", "weekdays").disabled).toBe(false);
    expect((q('input[role="switch"]') as HTMLInputElement).disabled).toBe(false);
    expect((button("Delete…") as HTMLButtonElement).disabled).toBe(true);
  });
});
