// @vitest-environment jsdom
//
// A routine run's report page (mockup C, with the user's changes: no run list, no About): the report rendered as markdown by the app's renderer, the run line, "Replaces #n you hadn't read", "Folded into #n",
// "Memory updated · +N lines", the problems as chips, the composer docked under it, See transcript (Watch transcript while it runs, Answer when it needs you), Previous / next, the controls of the schedule's own
// page, the box marking the run read as it answers, and every state: report, nothing to report, failed, running, needs you, loading, couldn't load. The run is Ronda's real-shaped pulse (`routineReportFixtures.ts`).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { Routine, RoutineRun } from "../../shared/routines";
import { pinDemoClock } from "../clock";
import { resetPackageAgentsForTest } from "../packageAgents";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { buttonNamed, domOf, toastMessages } from "./conversationTestSupport";

const mocks = vi.hoisted(() => ({ answer: vi.fn<(action: unknown) => Promise<void>>(), models: { current: [] as Array<{ providerID: string; id: string; name: string }> } }));
vi.mock("./openNeed", async (importOriginal) => ({ ...(await importOriginal<typeof import("./openNeed")>()), openNeedAction: mocks.answer }));
// the model catalogue is a module-level cache, so the first test to render decides it: a test that names models sets what it answers
vi.mock("../modelCatalog", () => ({ useModelCatalog: () => ({ models: mocks.models.current, defaultModel: null }) }));

import { RoutineReportPage } from "./RoutineReportPage";
import { PULSE_BODY, PULSE_LONG_EXTRA, pulseRoutine, pulseRuns } from "./routineReportFixtures";
import { SCHEDULES_NOW } from "./schedulesFixtures";

const RUNS = () => pulseRuns(SCHEDULES_NOW);
const byId = (id: string) => RUNS().find((r) => r.id === id)!;
const LEAD = { slug: "manta", name: "Manta", role: "lead", isolation: "none", description: "", model: null, color: "#000", builtIn: true, useWhen: null, notFor: null, notice: null, seats: [] };

let h: Harness | null = null;
beforeEach(() => {
  pinDemoClock(SCHEDULES_NOW);
  mocks.answer.mockReset().mockResolvedValue(undefined);
  resetStore();
  resetPackageAgentsForTest();
  mocks.models.current = [];
  useStore.setState({ appToasts: [] });
});
afterEach(() => {
  h?.unmount();
  h = null;
});

const { q, qa } = domOf(() => h);
const press = async (el: HTMLElement) => {
  await act(async () => void el.click());
  await h!.flush();
};
const button = (name: RegExp | string, scope: ParentNode = h!.container) => buttonNamed(scope, name);
const toasts = toastMessages;

type Opts = { run?: Partial<RoutineRun> & { id?: string }; routine?: Partial<Routine>; prev?: string | null; next?: string | null; get?: () => Promise<unknown>; absent?: string[]; api?: Record<string, unknown> };

async function open(runId = "pulse53", o: Opts = {}) {
  const base = byId(runId);
  const run = { ...base, ...o.run } as RoutineRun;
  const routine = pulseRoutine(o.routine);
  const onOpenRun = vi.fn();
  const onOpenSession = vi.fn();
  const onOpenSchedule = vi.fn();
  const onOpenSchedules = vi.fn();
  const onBackTo = vi.fn();
  const onChanged = vi.fn();
  const onOpenSettings = vi.fn();
  const onShowWhere = vi.fn(() => Promise.resolve());
  const runs = RUNS();
  const at = runs.findIndex((r) => r.id === runId);
  const { api } = installMockApi(
    {
      agentsList: () => Promise.resolve([LEAD]),
      routinesRunGet: o.get ?? (() => Promise.resolve({ run, routine, prevRunId: o.prev !== undefined ? o.prev : (runs[at - 1]?.id ?? null), nextRunId: o.next !== undefined ? o.next : (runs[at + 1]?.id ?? null) })),
      workHome: () => Promise.resolve({ version: 1, box: { needs: 0, ready: 0, facts: {} }, projects: [{ slug: "ronda", name: "Ronda", status: "quiet", facts: {}, strip: [] }] }),
      routinesSendToChat: () => Promise.resolve({ ok: true, sessionId: "ses_ronda_chat", messageId: "msg_new", chatName: "Ronda" }),
      routinesRunNow: () => Promise.resolve({ run: runs[runs.length - 1], alreadyQueued: false }),
      ...o.api,
    },
    { absent: o.absent ?? [] },
  );
  h = mount(
    <RoutineReportPage runId={runId} backLabel="Home" onBackTo={onBackTo} onOpenSchedules={onOpenSchedules} onOpenSchedule={onOpenSchedule} onOpenSettings={onOpenSettings} onOpenRun={onOpenRun} onOpenSession={onOpenSession} onShowWhere={onShowWhere} onChanged={onChanged} />,
  );
  await h.flush();
  await h.flush();
  return { api, run, routine, onOpenRun, onOpenSession, onOpenSchedule, onOpenSchedules, onOpenSettings, onBackTo, onChanged, onShowWhere };
}

describe("the report (run #53, findings)", () => {
  it("is the page of the run: its title as the heading, who and when, and the state in words", async () => {
    await open();
    expect(q("h1")!.textContent).toBe("Pulse Dec 20: a 3-week-old signup built 2 sites and opened a PR, then answered \"No\" in chat; build check breaks the starter preview");
    expect(q(".wm-rwhen")!.textContent).toBe("Run #53 · Today at 9:02");
    expect(q(".wm-pill")!.textContent).toBe("Report ready");
    expect(q("h1")!.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(q("h1"));
  });

  it("the run line: trigger, start, duration, tokens, and when you were told", async () => {
    await open();
    expect(q(".wm-rmeta")!.textContent).toBe("Scheduled run · started 9:02 · 13m 41s · 6.7M tokens · Notified you at 9:16");
  });

  it("names the model that ran it in the run line: the catalogue's name, '(auto)' when Auto chose it, nothing when the box doesn't know it", async () => {
    mocks.models.current = [{ providerID: "anthropic", id: "sonnet-5-5", name: "Sonnet 5.5" }];
    await open("pulse53", { run: { model: "anthropic/sonnet-5-5", modelAuto: true } });
    expect(q(".wm-rmeta")!.textContent).toBe("Scheduled run · started 9:02 · 13m 41s · 6.7M tokens · Sonnet 5.5 (auto) · Notified you at 9:16");
    h!.unmount();
    await open("pulse53", { run: { model: "anthropic/sonnet-5-5", modelAuto: false } });
    expect(q(".wm-rmeta")!.textContent).toContain("6.7M tokens · Sonnet 5.5 · Notified");
    h!.unmount();
    await open("pulse53");
    expect(q(".wm-rmeta")!.textContent).not.toMatch(/Sonnet|Auto/i);
  });

  it("filed quietly when nobody was told", async () => {
    await open("pulse51");
    expect(q(".wm-rmeta")!.textContent).toBe("Manual run · started 9:00 · 12m 00s · 6.1M tokens · Filed quietly");
  });

  it("the summary, then the report as markdown: headings, a table, bold and a list, not raw text", async () => {
    await open();
    expect(q(".wm-rsum")!.textContent).toContain("2 signups, 3 new sites, 8 edits, 1 PR");
    const md = q(".wm-rmd")!;
    expect([...md.querySelectorAll("h2")].map((e) => e.textContent)).toEqual(["Numbers", "Users who did something", "Problems", "Needs you"]);
    expect([...md.querySelectorAll("table th")].map((e) => e.textContent)).toEqual(["", "Count", "Note"]);
    expect(md.querySelectorAll("table tbody tr")).toHaveLength(5);
    expect(md.querySelector("strong")).toBeTruthy();
    expect(md.querySelectorAll("li").length).toBeGreaterThan(8);
    expect(md.textContent).not.toContain("**");
  });

  it("raw HTML in a report is shown as text, never run: the app's own sanitising renderer", async () => {
    const body = 'Before <img src="x" onerror="alert(1)"> <script>window.__pwned = 1</script> after';
    await open("pulse53", { run: { report: { outcome: "findings", title: "t", summary: "", body } } });
    const md = q(".wm-rmd")!;
    expect(md.querySelector("img, script")).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it("a table wider than the column scrolls sideways inside it, and the keyboard can reach it: a named, focusable region", async () => {
    await open("pulse53", { run: { report: { outcome: "findings", title: "t", summary: "", body: PULSE_BODY + PULSE_LONG_EXTRA } } });
    const scrollers = qa('.wm-rmd [role="region"]');
    expect(scrollers).toHaveLength(2); // the numbers and the slow wakes
    for (const s of scrollers) {
      expect(s.className).toContain("overflow-x-auto");
      expect(s.getAttribute("tabindex")).toBe("0");
      expect(s.getAttribute("aria-label")).toBe("Table");
      expect(s.querySelector("table")).toBeTruthy();
    }
  });

  it("a long report is all there, under the same heading", async () => {
    await open("pulse53", { run: { report: { outcome: "findings", title: "Long one", summary: "", body: PULSE_BODY + PULSE_LONG_EXTRA } } });
    const heads = qa(".wm-rmd h2").map((e) => e.textContent);
    expect(heads).toContain("Edit speed");
    expect(heads).toContain("Slow wakes");
    expect(qa("h1")).toHaveLength(1);
  });
});

describe("what the run did to other runs and to memory", () => {
  it("'Replaces #50, #49 you hadn't read', each a link to that run", async () => {
    const m = await open("pulse51");
    const callout = qa(".wm-callout").find((c) => c.textContent!.startsWith("Replaces"))!;
    expect(callout.textContent).toBe("Replaces #50, #49 you hadn’t read.");
    await press(button("#49", callout)!);
    expect(m.onOpenRun).toHaveBeenCalledWith("pulse49");
  });

  it("says 'and N more' past four", async () => {
    await open("pulse51", { run: { folds: Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, seq: 40 + i })) } });
    expect(q(".wm-callout")!.textContent).toBe("Replaces #40, #41, #42 and 3 more you hadn’t read.");
  });

  it("'Folded into run #51' on a run that was replaced, with Open #51", async () => {
    const m = await open("pulse50");
    expect(q(".wm-callout")!.textContent).toBe("Folded into run #51: read that one for the current picture. Open #51");
    await press(button("Open #51")!);
    expect(m.onOpenRun).toHaveBeenCalledWith("pulse51");
  });

  it("neither line on a run that replaced nothing and was not replaced", async () => {
    await open();
    expect(q(".wm-callout")).toBeNull();
  });

  it("'Memory updated · +3 lines' opens to the lines the run added", async () => {
    await open();
    const d = q("details.wm-mem")!;
    expect(d.querySelector("summary")!.textContent).toBe("Memory updated · +3 lines");
    expect([...d.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(byId("pulse53").memoryDiff!.added);
  });

  it("no memory line when the run added nothing", async () => {
    await open("pulse52");
    expect(q(".wm-mem")).toBeNull();
  });
});

describe("the problems", () => {
  it("are chips under the report, new first, then still open, then resolved, with counts", async () => {
    await open();
    expect(q(".wm-problems-h")!.textContent).toBe("Problems3 new1 still open1 resolved");
    const chips = qa(".wm-ichip");
    expect(chips.map((c) => c.querySelector(".wm-ichip-st")!.textContent)).toEqual(["New", "New", "New", "Still open", "Resolved"]);
    expect(chips[0].querySelector(".wm-ichip-tt")!.textContent).toBe("A build check knocks out the live preview on ronda's own starter site");
    expect(chips[0].getAttribute("title")).toContain("3 of 4 build checks");
    // hover border: the accent for new, else the colour of the status word
    expect(chips.map((c) => `${c.classList.contains("wm-tone-chip")} ${c.getAttribute("data-tone")}`)).toEqual(["true null", "true null", "true null", "true wait", "true ok"]);
  });

  it("only show: a chip is not a button and not a link", async () => {
    await open();
    expect(q(".wm-problems")!.querySelector("button, a, [role=button]")).toBeNull();
  });

  it("none when the run listed no problems", async () => {
    await open("pulse48");
    expect(q(".wm-problems")).toBeNull();
  });
});

describe("states", () => {
  it("nothing to report: its title and summary, the quiet pill", async () => {
    await open("pulse48");
    expect(q("h1")!.textContent).toBe("Nothing to report");
    expect(q(".wm-rsum")!.textContent).toBe("No signups, no edits, release checks normal.");
    expect(q(".wm-pill")!.textContent).toBe("Nothing to report");
    expect(q(".wm-pill")!.className).toContain("wm-pill-idle");
  });

  it("failed: 'The run didn't finish', the box's reason in red, folded into #51, and See transcript", async () => {
    await open("pulse49");
    expect(q("h1")!.textContent).toBe("The run didn’t finish");
    expect(q(".wm-rsum")!.textContent).toBe("PostHog returned 401: the API key was rotated and the run couldn't read analytics.");
    expect(q(".wm-rsum")!.className).toContain("wm-bad");
    expect(q(".wm-pill")!.textContent).toBe("Failed");
    expect(q(".wm-callout")!.textContent).toContain("Folded into run #51");
    expect(button("See transcript", q(".wm-rr-col")!)).toBeTruthy();
  });

  it("running: 'Run #54 is running', for how long, and Watch transcript in place of See transcript", async () => {
    await open("pulse53", { run: { id: "pulse54", seq: 54, status: "running", report: null, endedAt: null, tokens: null, notifiedAt: null, memoryDiff: null, trigger: "manual", startedAt: SCHEDULES_NOW - 4 * 60_000 } });
    expect(q("h1")!.textContent).toBe("Run #54 is running");
    expect(q(".wm-rmeta")!.textContent).toBe("Manual run · started 10:09 · running for 4m 00s");
    expect(q(".wm-rstate")!.textContent).toContain("Its report appears here when it files one.");
    expect(button("Watch transcript", q(".wm-rr-col")!)).toBeTruthy();
    expect(button("See transcript")).toBeUndefined();
    expect(q('[data-testid="routine-composer"]')).toBeNull();
  });

  it("needs you: the run's question as the heading, and Answer", async () => {
    await open("pulse53", { run: { status: "needs_input", report: null, endedAt: null, memoryDiff: null, question: "Use the key from the Ronda .env instead?" } });
    expect(q("h1")!.textContent).toBe("Use the key from the Ronda .env instead?");
    expect(q(".wm-pill")!.textContent).toBe("Needs you");
    expect(q(".wm-rmeta")!.textContent).toBe("Scheduled run · started 9:02"); // waiting for you, not running: no duration
    expect(button("Answer", q(".wm-rr-col")!)!.className).toContain("wm-btn-p");
    expect(button("See transcript")).toBeUndefined();
  });

  it("waiting in line: says so, with no transcript to open", async () => {
    await open("pulse53", { run: { status: "queued", startedAt: null, endedAt: null, report: null, sessionID: null } });
    expect(q("h1")!.textContent).toBe("Waiting in line");
    expect(q(".wm-rsum")!.textContent).toContain("waiting in line");
    expect(button(/transcript|Answer/)).toBeUndefined();
  });

  it("loading: nothing but the way back to Routines until the box answers", async () => {
    await open("pulse53", { get: () => new Promise(() => {}) });
    expect(q("h1")).toBeNull();
    expect(button("Routines", q('[data-testid="wm-report-crumbs"]')!)).toBeTruthy();
  });

  it("couldn't load: the box's reason, Retry asks again, and the way back stays", async () => {
    let fail = true;
    const run = byId("pulse53");
    const get = vi.fn(() => (fail ? Promise.reject(new Error("no such run")) : Promise.resolve({ run, routine: pulseRoutine(), prevRunId: null, nextRunId: null })));
    await open("pulse53", { get });
    expect(q('[role="alert"]')!.textContent).toContain("Couldn’t load this run’s report.");
    expect(q('[role="alert"]')!.getAttribute("title")).toBe("no such run");
    expect(button("Routines", q('[data-testid="wm-report-crumbs"]')!)).toBeTruthy();
    fail = false;
    await press(button("Retry")!);
    await h!.flush();
    expect(q("h1")).toBeTruthy();
  });
});

describe("the top bar", () => {
  it("the back link says where you came from and goes there", async () => {
    const m = await open();
    const back = q(".wm-back")!;
    expect(back.textContent).toBe("Home");
    await press(back);
    expect(m.onBackTo).toHaveBeenCalled();
  });

  it("no back link when the page wasn't opened from another one", async () => {
    pinDemoClock(SCHEDULES_NOW);
    const run = byId("pulse53");
    installMockApi({ agentsList: () => Promise.resolve([LEAD]), routinesRunGet: () => Promise.resolve({ run, routine: pulseRoutine(), prevRunId: null, nextRunId: null }) });
    h = mount(<RoutineReportPage runId="pulse53" onBackTo={() => {}} onOpenSchedules={() => {}} onOpenSchedule={() => {}} onOpenSettings={() => {}} onOpenRun={() => {}} onOpenSession={() => {}} onChanged={() => {}} />);
    await h.flush();
    await h.flush();
    expect(q(".wm-back")).toBeNull();
  });

  it("the crumbs lead to Routines and to this schedule's own page (its runs)", async () => {
    const m = await open();
    await press(button("Routines", q('[data-testid="wm-report-crumbs"]')!)!);
    expect(m.onOpenSchedules).toHaveBeenCalled();
    await press(button("Daily ronda pulse", q('[data-testid="wm-report-crumbs"]')!)!);
    expect(m.onOpenSchedule).toHaveBeenCalledWith("rondapuls");
    expect(q('[data-testid="wm-report-crumbs"] [aria-current="page"]')!.textContent).toBe("Run #53");
  });

  it("Previous and Next go to the run before and the run after; at the ends the button is off", async () => {
    const m = await open("pulse52");
    await press(button(/Previous/)!);
    expect(m.onOpenRun).toHaveBeenLastCalledWith("pulse51");
    await press(button(/Next/)!);
    expect(m.onOpenRun).toHaveBeenLastCalledWith("pulse53");
  });

  it("the oldest run has no Previous, the newest no Next", async () => {
    await open("pulse48");
    expect((button(/Previous/) as HTMLButtonElement).disabled).toBe(true);
    expect((button(/Next/) as HTMLButtonElement).disabled).toBe(false);
    h!.unmount();
    await open("pulse53");
    expect((button(/Next/) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the schedule's own controls, as on its page", () => {
  it("Active, Change it… and Run now are the Schedule page's: the same words and the same calls", async () => {
    const m = await open();
    expect(q(".wm-rr-name")!.textContent).toBe("Daily ronda pulse");
    expect(q(".wm-rr-sub")!.textContent).toBe("Every day at 9:00 · Ronda · Manta decides when to tell you");
    expect(q('input[role="switch"]')!.hasAttribute("checked") || (q('input[role="switch"]') as HTMLInputElement).checked).toBe(true);
    await press(button("Run now")!);
    expect(m.api.calls.routinesRunNow).toEqual([["rondapuls"]]);
    expect(q('.wm-rr-btns [role="status"]')!.textContent).toBe("Queued: runs now");
    await press(button(/^Change it…/)!);
    expect(m.onOpenSettings).toHaveBeenCalledTimes(1); // the routine's settings page, not Manta's conversation
  });

  it("the switch asks the box to pause it, and the page shows the box's answer", async () => {
    let enabled = true;
    const run = byId("pulse53");
    const m = await open("pulse53", {
      get: () => Promise.resolve({ run, routine: pulseRoutine({ enabled }), prevRunId: null, nextRunId: null }),
      api: { routinesUpdate: (_id: string, patch: { enabled: boolean }) => ((enabled = patch.enabled), Promise.resolve(pulseRoutine({ enabled }))) },
    });
    await press(q('input[role="switch"]')!);
    expect(m.api.calls.routinesUpdate).toEqual([["rondapuls", { enabled: false }]]);
    await h!.flush();
    expect((q('input[role="switch"]') as HTMLInputElement).checked).toBe(false);
  });

  it("a schedule that runs inside a chat has no switch and no Run now", async () => {
    await open("pulse53", { routine: { destination: { type: "session", sessionID: "s", followupId: "f", enabledBeforeMove: true } } });
    expect(q('input[role="switch"]')).toBeNull();
    expect(button("Run now")).toBeUndefined();
  });
});

describe("marked read when opened", () => {
  it("asks the box for the run (it marks a finished run read as it answers) and tells the page that counts it", async () => {
    const m = await open();
    expect(m.api.calls.routinesRunGet).toEqual([["pulse53"]]);
    expect(m.onChanged).toHaveBeenCalledTimes(1);
  });

  it("left open for a quarter of an hour it asks nothing more; a hint from the box is one more read", async () => {
    vi.useFakeTimers();
    const run = byId("pulse53");
    const get = vi.fn(() => Promise.resolve({ run, routine: pulseRoutine(), prevRunId: null, nextRunId: null }));
    let hint: () => void = () => {};
    installMockApi({ agentsList: () => Promise.resolve([LEAD]), routinesRunGet: get, onRoutinesUpdated: (cb: () => void) => ((hint = cb), () => {}) });
    h = mount(<RoutineReportPage runId="pulse53" onBackTo={() => {}} onOpenSchedules={() => {}} onOpenSchedule={() => {}} onOpenSettings={() => {}} onOpenRun={() => {}} onOpenSession={() => {}} onChanged={() => {}} />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15 * 60_000)));
    expect(get).toHaveBeenCalledTimes(1);
    act(() => hint());
    await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
    expect(get).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

describe("See transcript", () => {
  it("opens the run's session in its project's Sessions: the project's slug, the run's task and session, and a name for back", async () => {
    const m = await open();
    await press(button("See transcript")!);
    await h!.flush();
    expect(m.onOpenSession).toHaveBeenCalledTimes(1);
    expect(m.onOpenSession.mock.calls[0][0]).toEqual({ slug: "ronda", key: "job_pulse53", sessionId: "ses_pulse53", title: "Daily ronda pulse · Run #53" });
  });

  it("uses the project id the box recorded on the run, and doesn't look the name up", async () => {
    const m = await open("pulse53", { run: { projectSlug: "ronda-2" }, api: { workHome: () => Promise.reject(new Error("must not be asked")) } });
    await press(button("See transcript")!);
    expect(m.onOpenSession.mock.calls[0][0]).toMatchObject({ slug: "ronda-2", key: "job_pulse53" });
    expect(toasts()).toEqual([]);
  });

  it("with no project id (a run an older box started), the project called by its name is looked up", async () => {
    const m = await open("pulse53", { run: { projectSlug: null } });
    await press(button("See transcript")!);
    expect(m.onOpenSession.mock.calls[0][0]).toMatchObject({ slug: "ronda" });
  });

  it("a run with a project id has its transcript even where the routine and run name no project", async () => {
    await open("pulse53", { routine: { projectName: null }, run: { projectName: null, projectSlug: "ronda" } });
    expect(button("See transcript")).toBeTruthy();
  });

  it("is the same button in a failed run's card as in the top bar", async () => {
    const m = await open("pulse49");
    await press(button("See transcript", q(".wm-rr-col")!)!);
    await h!.flush();
    expect(m.onOpenSession.mock.calls[0][0]).toMatchObject({ key: "job_pulse49", sessionId: "ses_pulse49" });
  });

  it("a project the box doesn't list is a toast with the reason, and nothing opens", async () => {
    const m = await open("pulse53", { api: { workHome: () => Promise.resolve({ version: 1, box: { needs: 0, ready: 0, facts: {} }, projects: [] }) } });
    await press(button("See transcript")!);
    await h!.flush();
    expect(m.onOpenSession).not.toHaveBeenCalled();
    expect(toasts().join(" ")).toContain("Couldn’t open the transcript: The box doesn’t list a project called Ronda.");
  });

  it("is not drawn for a schedule in no project, or a run with no session", async () => {
    await open("pulse53", { routine: { projectName: null }, run: { projectName: null } });
    expect(button(/transcript/)).toBeUndefined();
    h!.unmount();
    await open("pulse53", { run: { sessionID: null } });
    expect(button(/transcript/)).toBeUndefined();
  });

  it("is not drawn where the transport has no Sessions to open it in", async () => {
    await open("pulse53", { absent: ["agentsTasks"] });
    expect(button(/transcript/)).toBeUndefined();
  });

  it("Watch transcript opens the same session while it runs", async () => {
    const m = await open("pulse53", { run: { id: "pulse54", seq: 54, status: "running", report: null, endedAt: null, tokens: null, notifiedAt: null, memoryDiff: null, jobId: "job_pulse54", sessionID: "ses_pulse54" } });
    await press(button("Watch transcript")!);
    await h!.flush();
    expect(m.onOpenSession.mock.calls[0][0]).toMatchObject({ key: "job_pulse54", sessionId: "ses_pulse54" });
  });
});

describe("Answer", () => {
  const needs = { status: "needs_input", report: null, endedAt: null, memoryDiff: null, question: "Use the .env key?" } as const;

  it("goes where the task's question is answered: the run's own task session, the Needs-you row's own action", async () => {
    await open("pulse53", { run: needs });
    await press(button("Answer", q(".wm-rr-col")!)!);
    await h!.flush();
    expect(mocks.answer).toHaveBeenCalledWith({ kind: "job", jobId: "job_pulse53" }, expect.any(Function));
  });

  it("a session that can't be opened is a toast with the reason", async () => {
    mocks.answer.mockRejectedValue(new Error("that conversation isn’t open in a window"));
    await open("pulse53", { run: needs });
    await press(button("Answer", q(".wm-rr-col")!)!);
    await h!.flush();
    expect(toasts().join(" ")).toContain("Couldn’t open the run’s session: that conversation isn’t open in a window.");
  });

  it("not drawn for a run with no task to answer in", async () => {
    await open("pulse53", { run: { ...needs, jobId: null } });
    expect(button("Answer")).toBeUndefined();
  });
});

describe("the composer", () => {
  const type = async (el: HTMLTextAreaElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });

  it("is docked under the report, outside it, with the report's words about where it sends", async () => {
    await open();
    const dock = q(".wm-rr-dock")!;
    expect(dock.querySelector('[data-testid="routine-composer"]')).toBeTruthy();
    expect(q('[data-testid="wm-report"]')!.contains(dock)).toBe(false);
    expect(dock.textContent).toContain("Sends this report to the Ronda chat");
  });

  it("sends the report and your words to the project chat, and says it went", async () => {
    const m = await open();
    await type(q(".wm-rr-dock textarea") as HTMLTextAreaElement, "fix the preview");
    await press(q('[aria-label="Send the report to the chat"]')!);
    await h!.flush();
    expect(m.api.calls.routinesSendToChat).toEqual([[{ runId: "pulse53", text: "fix the preview" }]]);
    expect(q(".wm-rr-dock")!.textContent).toContain("Sent to the Ronda chat.");
  });

  it("a send that fails keeps your words and says why", async () => {
    await open("pulse53", { api: { routinesSendToChat: () => Promise.reject(new Error("the chat is gone")) } });
    const box = q(".wm-rr-dock textarea") as HTMLTextAreaElement;
    await type(box, "fix it");
    await press(q('[aria-label="Send the report to the chat"]')!);
    await h!.flush();
    expect(q('.wm-rr-dock [role="alert"]')!.textContent).toBe("Couldn't send — the chat is gone");
    expect(box.value).toBe("fix it");
  });

  it("the page reads the run again after a send, so its line shows what came of it", async () => {
    const m = await open();
    await type(q(".wm-rr-dock textarea") as HTMLTextAreaElement, "go");
    await press(q('[aria-label="Send the report to the chat"]')!);
    await h!.flush();
    expect(m.api.calls.routinesRunGet).toHaveLength(2);
    expect(m.onChanged).toHaveBeenCalledTimes(2);
  });

  it("none for a run with no report: failed, running, needs you", async () => {
    await open("pulse49");
    expect(q(".wm-rr-dock")).toBeNull();
  });
});

describe("Sent to the … chat", () => {
  it("is the status line of the report: what became of it, opening the chat at the message", async () => {
    const m = await open("pulse51");
    const line = q("button.wm-sent")!;
    expect(line.textContent).toBe("Sent to the Ronda chat · Manta handed it to @dev");
    await press(line);
    await h!.flush();
    expect(m.onShowWhere).toHaveBeenCalledWith("ronda", { sessionId: "ses_ronda_chat", messageId: "msg_pulse51" });
  });

  it("a chat that can't be opened is a toast with the reason", async () => {
    const m = await open("pulse51");
    m.onShowWhere.mockRejectedValue(new Error("Couldn’t open the conversation: that conversation isn’t open any more."));
    await press(q("button.wm-sent")!);
    await h!.flush();
    expect(toasts().join(" ")).toContain("that conversation isn’t open any more");
  });

  it("'Already sent · still open' is only said, not a button", async () => {
    await open("pulse52", { run: { sent: [], alreadyOpen: 1 } });
    expect(q("button.wm-sent")).toBeNull();
    expect(q(".wm-sent")!.textContent).toBe("Already sent · still open");
  });

  it("nothing when nothing was sent", async () => {
    await open("pulse52");
    expect(q(".wm-sent")).toBeNull();
  });
});

describe("the run's pages in the report card (HTML artifacts step 2)", () => {
  const FUNNEL = { id: "art_funnel", title: "Signup funnel · 14 – 20 Dec", createdAt: new Date(2026, 11, 20, 9, 2).getTime(), url: `https://box.example/artifact-pages/${"cd".repeat(32)}` };
  const withPages = (extra: Record<string, unknown>) => () => {
    const runs = RUNS();
    const run = byId("pulse53");
    const at = runs.findIndex((r) => r.id === "pulse53");
    return Promise.resolve({ run, routine: pulseRoutine(), prevRunId: runs[at - 1]?.id ?? null, nextRunId: runs[at + 1]?.id ?? null, ...extra });
  };

  it("draws a page the run delivered inside the card, after the summary and before the report's text, with 'numbers as of <time>' in its header and no sandbox or no-network line", async () => {
    await open("pulse53", { get: withPages({ pages: [FUNNEL] }) });
    const card = q('[data-testid="wm-report"]')!;
    const embed = card.querySelector<HTMLElement>("section.wm-inl")!;
    expect(embed).not.toBeNull();
    expect(embed.dataset.variant).toBe("report");
    expect(embed.textContent).toContain("Signup funnel · 14 – 20 Dec");
    expect(embed.textContent).toContain("numbers as of 9:02");
    expect(card.textContent).not.toMatch(/sandbox|no network/i);
    const f = embed.querySelector("iframe")!;
    expect(f.getAttribute("src")).toBe(FUNNEL.url);
    expect(f.getAttribute("sandbox")).toBe("allow-scripts");
    // in the card: after the summary, before the report's markdown
    const summary = card.querySelector(".wm-rsum")!;
    const md = card.querySelector(".wm-rmd")!;
    expect(summary.compareDocumentPosition(embed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(embed.compareDocumentPosition(md) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // ⤢ is there, and the report text is whole
    expect(embed.querySelector('button[aria-label="Open over the page"]')).not.toBeNull();
    expect(md.textContent).toContain("Dec 20");
  });

  it("with no page (a run that made none, or a box before this step) the card is exactly as it was", async () => {
    await open("pulse53");
    expect(q("section.wm-inl")).toBeNull();
    expect(q(".wm-rpage-fail")).toBeNull();
    h!.unmount();
    h = null;
    await open("pulse53", { get: withPages({ pages: [] }) });
    expect(q("section.wm-inl")).toBeNull();
  });

  it("a page that can't be read, or a box with no address for pages, is said, and the report text stays complete", async () => {
    await open("pulse53", { get: withPages({ pages: [], pagesError: "The run's pages couldn't be read." }) });
    expect(q('.wm-rpage-fail[role="alert"]')!.textContent).toBe("The run's pages couldn't be read. The report is complete without them.");
    expect(q(".wm-rmd")!.textContent).toContain("Dec 20");
    h!.unmount();
    h = null;
    await open("pulse53", { get: withPages({ pages: [{ ...FUNNEL, url: null }] }) });
    expect(q("iframe")).toBeNull();
    expect(q(".wm-rpage-fail")!.textContent).toMatch(/Signup funnel.*didn’t load.*report is complete without it/);
  });
});
