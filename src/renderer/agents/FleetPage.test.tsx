// @vitest-environment jsdom
//
// The Fleet page (docs/superpowers/specs/2026-11-28-fleet-redesign.md, mockup v10): Projects / Agents rows with the statuses the
// box records, the top card for decisions, Ended today, Details with Stop (behind a native dialog) and Resume, and every state —
// loading, load error, box unreachable, failed action, many items, an older box.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionRow } from "../SessionRow";
import type { AgentInfo, DelegateJob, FleetEnded, FleetProject, FleetTask, FleetTasks, NeedsYou } from "../../shared/types";
import { refreshModelCatalog } from "../modelCatalog";
import { resetPackageAgentsForTest } from "../packageAgents";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import type { AgentsRead } from "./useAgentsRead";
import { FleetPage } from "./FleetPage";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  proto.close = function (this: HTMLDialogElement, value?: string) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    if (value !== undefined) this.returnValue = value;
    this.dispatchEvent(new Event("close"));
  };
  Element.prototype.scrollIntoView = () => {};
});

const agent = (slug: string, name: string, over: Partial<AgentInfo> = {}): AgentInfo => ({
  slug,
  name,
  description: `${name} agent`,
  isolation: "none",
  model: null,
  color: "#336699",
  builtIn: false,
  role: "specialist",
  useWhen: null,
  notFor: null,
  notice: null,
  ...over,
});
const AGENTS = [agent("dev", "Dev"), agent("pd", "Product Designer")];

const task = (over: Partial<FleetTask> = {}): FleetTask => ({
  jobId: "j1",
  rootJobId: "j1",
  title: "Let Manta hand work to agents more than once per request",
  agentSlug: "dev",
  project: "mantaui",
  projectName: "mantaui",
  startedAt: NOW - 18 * MIN,
  branch: "agent/dev/handoff-limit",
  askedBy: { by: "manta", sessionId: "ses_chat" },
  status: "in-progress",
  pausedAt: null,
  ...over,
});
const ended = (over: Partial<FleetEnded> = {}): FleetEnded => ({
  jobId: "e1",
  rootJobId: "e1",
  title: "Give skill trials more disk space",
  agentSlug: "dev",
  project: "mantaui",
  projectName: "mantaui",
  startedAt: NOW - 2 * 3_600_000,
  branch: "agent/dev/trial-volume",
  askedBy: { by: "you" },
  endedAt: NOW - 40 * MIN,
  outcome: "done",
  sentence: "Its changes are in the project.",
  facts: "6 files changed · branch agent/dev/trial-volume (in the project)",
  ...over,
});

const tasksData = (over: Partial<FleetTasks> = {}): FleetTasks => ({
  asOf: NOW,
  running: [
    task(),
    task({ jobId: "j2", title: "Mock up a simpler agent profile page", agentSlug: "pd", askedBy: { by: "you" } }),
    task({ jobId: "j3", title: "Upgrade the file tree", project: "ethernal", projectName: "ethernal" }),
    task({ jobId: "j4", title: "Add speaker names to transcript exports", project: "capo", projectName: "capo", status: "paused-by-you", pausedAt: NOW - 3 * 3_600_000 }),
  ],
  ended: [ended(), ended({ jobId: "e2", title: "Write the release notes", outcome: "didnt-finish", sentence: "It ran out of time.", endedAt: NOW - 60 * MIN }), ended({ jobId: "e3", title: "Refresh the notes", outcome: "interrupted", sentence: "It was cut off when the box restarted.", agentSlug: "pd" }), ended({ jobId: "e4", title: "Stopped thing", outcome: "stopped", sentence: "You stopped it. What it had done so far is kept." })],
  cap: 10,
  full: false,
  ...over,
});

const read = <T,>(data: T | null, over: Partial<AgentsRead<T>> = {}): AgentsRead<T> => ({
  data,
  error: null,
  refreshError: null,
  updatedAt: NOW,
  unsupported: false,
  loading: false,
  reload: () => Promise.resolve(),
  ...over,
});
const needs = (over: Partial<NeedsYou> = {}): NeedsYou => ({ questions: [], changes: [], reviews: [], count: 0, ...over });

const storeJob = (over: Partial<DelegateJob> = {}): DelegateJob =>
  ({
    id: "j1",
    agent: "agent-dev",
    name: "x",
    status: "running",
    childSessionID: "ses_child1",
    parentSessionID: "ses_chat",
    view: {
      rev: { epoch: 1, n: 1 },
      asOf: NOW,
      state: "working",
      headline: "running the delegate tests",
      headlineSource: "checklist",
      steps: {
        done: 1,
        total: 3,
        current: "Remove the cap",
        items: [
          { text: "Find where the limit is enforced", status: "done" },
          { text: "Remove the cap", status: "current" },
          { text: "Run the tests", status: "pending" },
        ],
        source: "checklist",
        planRevision: 1,
        grewAt: null,
      },
      bar: 0.4,
      live: null,
      startedAt: NOW - 18 * MIN,
      endedAt: null,
      lastProgressAt: NOW,
      ceilingAt: null,
      milestones: [],
      files: null,
      usage: null,
      model: null,
    },
    ...over,
  }) as unknown as DelegateJob;

describe("FleetPage", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const onOpenNeeds = vi.fn();
  const reload = vi.fn(() => Promise.resolve());

  beforeEach(() => {
    localStorage.clear();
    resetStore({ usage: [], jobs: {}, jobSkew: {}, drafts: [], connectionState: { state: "connected" } } as never);
    resetPackageAgentsForTest();
    onOpenNeeds.mockClear();
    reload.mockClear();
    vi.spyOn(Date, "now").mockReturnValue(NOW);
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function open(props: { tasks?: AgentsRead<FleetTasks>; needs?: AgentsRead<NeedsYou> } = {}, overrides: Record<string, unknown> = {}) {
    ({ api } = installMockApi({
      agentsList: () => Promise.resolve(AGENTS),
      delegateOpenSession: () => Promise.resolve({ ok: true, tmuxSession: "manta", windowIndex: 2 }),
      delegateStop: () => Promise.resolve({ ok: true }),
      delegateResume: () => Promise.resolve({ ok: true }),
      ...overrides,
    }));
    h = mount(<FleetPage tasks={props.tasks ?? read(tasksData(), { reload })} needs={props.needs ?? read(needs())} onOpenNeeds={onOpenNeeds} />);
    await h.flush();
    await h.flush();
  }
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const text = () => h!.container.textContent ?? "";
  const byLabel = (label: string) => h!.container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
  const byText = (t: string) => [...h!.container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === t);
  async function click(el: Element | null | undefined) {
    expect(el).toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
    await h!.flush();
  }

  it("Projects is the default: a group per project, rows with title, agent and status in columns, and no 'asked by' on a row", async () => {
    await open();
    expect(qa('[data-testid="fleet-group"]').map((g) => g.dataset.group)).toEqual(["mantaui", "ethernal", "capo"]);
    const row = q('[data-job="j1"]')!;
    expect(row.textContent).toContain("Let Manta hand work to agents more than once per request");
    expect(q('[data-job="j1"] [data-testid="fleet-task-who"]')?.textContent).toContain("Dev");
    expect(q('[data-job="j1"] [data-testid="fleet-task-who"] .truncate')?.textContent).toBe("Dev");
    expect(q('[data-job="j1"] [data-testid="fleet-task-status"]')?.textContent).toBe("In progress");
    expect(text()).not.toMatch(/asked by/i);
    // the group summary says what is in it
    expect(q('[data-group="capo"]')?.textContent).toContain("1 paused");
    expect(q('[data-group="mantaui"]')?.textContent).toContain("2 in progress");
  });

  it("the Agents view groups by agent and shows the project in the second column; the choice is remembered", async () => {
    await open();
    await click(byText("Agents"));
    expect(qa('[data-testid="fleet-group"]').map((g) => g.dataset.group)).toEqual(["dev", "pd"]);
    expect(q('[data-job="j1"] [data-testid="fleet-task-who"]')?.textContent).toBe("mantaui");
    expect(localStorage.getItem("manta:fleet:view")).toBe("agents");
    h!.unmount();
    await open();
    expect(qa('[data-testid="fleet-group"]').map((g) => g.dataset.group)).toEqual(["dev", "pd"]);
  });

  it("the Projects / Agents switch is outside the window's drag region, so a click on it reaches the app", async () => {
    // The header bar is a window drag region (`titlebar-drag`); Electron swallows clicks inside one, so every control in it
    // needs a `titlebar-no-drag` ancestor closer than the drag region. jsdom cannot show this: the click above passes anyway.
    await open();
    const header = q(".manta-agents-header")!;
    expect(header.className).toContain("titlebar-drag");
    for (const b of header.querySelectorAll<HTMLElement>("button")) {
      const owner = b.closest(".titlebar-no-drag, .titlebar-drag");
      expect(owner?.className, `${b.textContent} is in a drag region`).toContain("titlebar-no-drag");
    }
    expect(header.querySelectorAll("button").length).toBeGreaterThanOrEqual(2);
  });

  it("the header counts the work: n in progress · n paused", async () => {
    await open();
    expect(q('[data-testid="fleet-header-counts"]')?.textContent).toBe("3 in progress · 1 paused");
  });

  it("a paused task says Paused by you, how long ago, and offers Resume", async () => {
    await open();
    const st = q('[data-job="j4"] [data-testid="fleet-task-status"]')!;
    expect(st.textContent).toContain("Paused by you");
    expect(st.textContent).toContain("3h ago");
    expect(byLabel("Resume: Add speaker names to transcript exports")).toBeTruthy();
    expect(byLabel("Resume: Upgrade the file tree")).toBeNull();
  });

  it("Resume calls the box with the task, announces it and reads again", async () => {
    await open();
    await click(byLabel("Resume: Add speaker names to transcript exports"));
    expect(api.calls.delegateResume).toEqual([["j4"]]);
    expect(reload).toHaveBeenCalled();
    expect(q('[role="status"].sr-only')?.textContent).toContain("Resumed: Add speaker names to transcript exports");
  });

  it("a refused Resume says why under the row; nothing is silent", async () => {
    await open({}, { delegateResume: () => Promise.resolve({ ok: false, error: "too many jobs are running" }) });
    await click(byLabel("Resume: Add speaker names to transcript exports"));
    expect(q('[data-job="j4"] [data-testid="fleet-task-error"]')?.textContent).toContain("Couldn’t resume it. too many jobs are running");
    await open({}, { delegateResume: () => Promise.reject(new Error("The box didn't answer")) });
    await click(byLabel("Resume: Add speaker names to transcript exports"));
    expect(q('[data-job="j4"] [data-testid="fleet-task-error"]')?.textContent).toContain("The box didn't answer");
  });

  it("with the box full, Resume is disabled and its title says why", async () => {
    await open({ tasks: read(tasksData({ full: true, cap: 10 })) });
    const b = byLabel("Resume: Add speaker names to transcript exports")!;
    expect(b.disabled).toBe(true);
    expect(b.title).toBe("Can’t resume yet: 10 tasks are already running. It can start when one finishes.");
  });

  it("top of Fleet: a card for decisions that block, with Review → to Needs you; optional questions are not mentioned", async () => {
    await open({ needs: read(needs({ changes: [{ id: "c1", slug: "pd", agentName: "Product Designer", kind: "update", state: "pending" } as never], questions: [{ id: "q", questions: [] } as never] })) });
    const card = q('[data-testid="fleet-needs-card"]')!;
    expect(card.textContent).toContain("1 decision is waiting for you");
    expect(card.textContent).toContain("Approve the change to Product Designer");
    expect(card.textContent).toContain("Review");
    expect(q('[data-testid="fleet-calm"]')).toBeNull();
    await click(card);
    expect(onOpenNeeds).toHaveBeenCalledTimes(1);
  });

  it("with nothing to decide there is no calm line at all — also when only optional questions are open", async () => {
    await open();
    expect(q('[data-testid="fleet-calm"]')).toBeNull();
    expect(text()).not.toContain("Nothing needs you right now");
    h!.unmount();
    await open({ needs: read(needs({ questions: [{ id: "q", questions: [] } as never] })) });
    expect(q('[data-testid="fleet-calm"]')).toBeNull();
    expect(text()).not.toContain("Nothing needs you right now");
    expect(text()).not.toMatch(/question/i);
  });

  it("Ended today: title, agent · project · when, the sentence, the badge in the status column, Open session — and no New badge, no Undo", async () => {
    await open();
    const rows = qa('[data-testid="fleet-ended-row"]');
    expect(rows).toHaveLength(4);
    expect(rows[0].textContent).toContain("Give skill trials more disk space");
    expect(rows[0].textContent).toContain("Dev");
    expect(rows[0].textContent).toContain("mantaui · 40m ago");
    expect(rows[0].textContent).toContain("Its changes are in the project.");
    expect(rows.map((r) => q(`[data-job="${r.dataset.job}"] [data-testid="fleet-ended-badge"]`)?.textContent)).toEqual(["Ended", "Didn’t finish", "Interrupted", "Stopped by you"]);
    expect(byLabel("Open session: Give skill trials more disk space")).toBeTruthy();
    expect(text()).not.toMatch(/\bNew\b/);
    expect(text()).not.toMatch(/Undo|Earlier days|Should have asked/);
    expect(q('[data-testid="fleet-ended"]')?.textContent).toContain("4 tasks");
  });

  it("Ended today shows the first four and the rest behind a native <details> 'Show N more'", async () => {
    const many = Array.from({ length: 7 }, (_, i) => ended({ jobId: `m${i}`, title: `Task ${i}` }));
    await open({ tasks: read(tasksData({ ended: many })) });
    const more = q('[data-testid="fleet-ended-more"]') as HTMLDetailsElement;
    expect(more.tagName).toBe("DETAILS");
    expect(more.open).toBe(false);
    expect(more.querySelector("summary")?.textContent).toContain("Show 3 more");
    expect(qa('[data-testid="fleet-ended-row"]')).toHaveLength(7);
  });

  it("Open session opens the task's session; a refusal is said on the page", async () => {
    await open();
    await click(byLabel("Open session: Upgrade the file tree"));
    expect(api.calls.delegateOpenSession).toEqual([[{ jobId: "j3" }]]);
    h!.unmount();
    await open({}, { delegateOpenSession: () => Promise.resolve({ ok: false, error: "That task has no window any more" }) });
    await click(byLabel("Open session: Upgrade the file tree"));
    expect(q('[data-testid="fleet-open-error"]')?.textContent).toContain("That task has no window any more");
    expect(q('[data-testid="fleet-open-error"]')?.getAttribute("role")).toBe("alert");
  });

  it("Details: who and where (agent, project, asked by), the status with the current step — and Esc closes it", async () => {
    resetStore({ jobs: { ses_child1: storeJob() }, jobSkew: {}, connectionState: { state: "connected" }, projects: [{ tmuxSession: "m", defaultCwd: "/m", windows: [{ index: 0, name: "Limits cleanup", opencodeSessionId: "ses_chat" }] }] } as never);
    await open();
    await click(byLabel("Details: Let Manta hand work to agents more than once per request"));
    const d = q('[data-testid="fleet-details"]')!;
    expect(d.textContent).toContain("Manta in Limits cleanup");
    expect(d.textContent).toContain("Dev");
    expect(d.textContent).toContain("mantaui");
    expect(d.querySelector('[data-testid="fleet-details-status"]')?.textContent).toContain("In progress");
    expect(d.querySelector('[data-testid="fleet-details-now"]')?.textContent).toBe("running the delegate tests");
    expect(d.getAttribute("aria-labelledby")).toBe("fleet-details-title");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(q('[data-testid="fleet-details-panel"]')?.hasAttribute("data-open")).toBe(false);
  });

  it("Details are simpler: no branch, no start time — whatever the row already says is not repeated", async () => {
    resetStore({ jobs: { ses_child1: storeJob() }, jobSkew: {}, connectionState: { state: "connected" } } as never);
    await open();
    await click(byLabel("Details: Let Manta hand work to agents more than once per request"));
    const d = q('[data-testid="fleet-details"]')!;
    expect(d.textContent).not.toContain("agent/dev/handoff-limit");
    expect(d.textContent).not.toMatch(/branch/i);
    expect(d.textContent).not.toContain("Started");
    expect(d.textContent).not.toContain("Technical record");
    // an ended task's record has no branch either, but keeps the facts that aren't the branch
    await click(byLabel("Details: Give skill trials more disk space"));
    const e = q('[data-testid="fleet-details"]')!;
    expect(e.textContent).not.toContain("agent/dev/trial-volume");
    expect(e.textContent).not.toMatch(/branch/i);
    expect(e.textContent).toContain("6 files changed");
    expect(e.textContent).toContain("Its changes are in the project.");
  });

  it("Details of a running task bring back its checklist: right under the status and current sentence, done items checked, the current one spinning; an ended task has none", async () => {
    resetStore({ jobs: { ses_child1: storeJob() }, jobSkew: {}, connectionState: { state: "connected" } } as never);
    await open();
    await click(byLabel("Details: Let Manta hand work to agents more than once per request"));
    const d = q('[data-testid="fleet-details"]')!;
    const list = d.querySelector('[data-testid="fleet-details-checklist"]')!;
    expect(list).toBeTruthy();
    expect(d.textContent).toContain("Checklist · 1 of 3 done");
    const items = [...list.querySelectorAll("li")];
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining("Find where the limit is enforced"),
      expect.stringContaining("Remove the cap"),
      expect.stringContaining("Run the tests"),
    ]);
    expect(items[0].textContent).toContain("✓");
    expect(items[0].textContent).toContain("(done)");
    expect(items[1].querySelector(".animate-spin")).toBeTruthy();
    expect(items[1].textContent).toContain("(current step)");
    expect(items[2].querySelector(".animate-spin")).toBeNull();
    expect(items[2].textContent).toContain("(to do)");
    // placed after the status + sentence, before the Agent / Project fields
    const status = d.querySelector('[data-testid="fleet-details-status"]')!;
    const who = d.querySelector("dl")!;
    const order = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(order(status, list)).toBe(true);
    expect(order(list, who)).toBe(true);
    // the rest of the simplified panel is unchanged
    expect(d.textContent).not.toMatch(/branch/i);
    expect(d.textContent).not.toContain("Technical record");
    // an ended task: no checklist
    await click(byLabel("Details: Give skill trials more disk space"));
    const e = q('[data-testid="fleet-details"]')!;
    expect(e.querySelector('[data-testid="fleet-details-checklist"]')).toBeNull();
    expect(e.textContent).not.toContain("Checklist");
  });

  it("an in-progress task spins: the app's own spinner on its row and in Details; a paused one shows a still dot", async () => {
    await open();
    const spin = (sel: string) => q(`${sel} .animate-spin`);
    expect(spin('[data-job="j1"] [data-testid="fleet-task-status"]')).toBeTruthy();
    expect(spin('[data-job="j1"] [data-testid="fleet-task-status"]')?.className).toContain("motion-reduce:animate-none");
    expect(spin('[data-job="j4"] [data-testid="fleet-task-status"]')).toBeNull();
    await click(byLabel("Details: Let Manta hand work to agents more than once per request"));
    expect(spin('[data-testid="fleet-details-status"]')).toBeTruthy();
    await click(byLabel("Details: Add speaker names to transcript exports"));
    expect(spin('[data-testid="fleet-details-status"]')).toBeNull();
    // an ended task is over: nothing spins
    await click(byLabel("Details: Write the release notes"));
    expect(q('[data-testid="fleet-details"] .animate-spin')).toBeNull();
  });

  it("a subagent that is in progress spins in Details too", async () => {
    const withSubs = task({ subs: [{ key: "s1", title: "Audit the pricing page", status: "in-progress", agentSlug: "pd", jobId: "s1" }, { key: "s2", title: "Fix the footer", status: "didnt-finish", agentSlug: "dev", jobId: "s2" }] as never });
    await open({ tasks: read(tasksData({ running: [withSubs] })) });
    await click(byLabel("Details: Let Manta hand work to agents more than once per request"));
    const subs = qa('[data-testid="fleet-details-sub"]');
    expect(subs[0].querySelector(".animate-spin")).toBeTruthy();
    expect(subs[1].querySelector(".animate-spin")).toBeNull();
  });

  it("text hierarchy: a group heading is a small uppercase section label, a row title is body text — they never share a style", async () => {
    await open({ tasks: read(tasksData({ running: [task({ oneLiner: "Running the tests" })] })) });
    const heading = q('[data-testid="fleet-group"] h2')!;
    const title = q('[data-job="j1"] button')!;
    expect(heading.className).toContain("uppercase");
    expect(heading.className).toContain("text-meta");
    expect(title.className).not.toContain("uppercase");
    expect(title.className).toContain("text-body");
    // the one-liner is the quiet second level
    expect(q('[data-job="j1"] [data-testid="fleet-task-line"]')?.className).toContain("text-text-muted");
    const ended = q('[data-testid="fleet-ended"] h2')!;
    expect(ended.className).toBe(heading.className);
  });

  it("the row whose Details are open is marked (aria-current + the active fill, 12px past the row); closing the panel clears it", async () => {
    await open();
    const current = () => qa('[aria-current="true"]');
    expect(current()).toHaveLength(0);
    await click(byLabel("Details: Upgrade the file tree"));
    expect(current()).toHaveLength(1);
    expect(current()[0].getAttribute("aria-label")).toBe("Details: Upgrade the file tree");
    const li = current()[0].closest("li")!;
    expect(li.dataset.selected).toBe("");
    expect(li.className).toContain("bg-fill-active");
    expect(li.className).toContain("12px_0_0_var(--fill-active)");
    expect(q('[data-job="j1"]')!.hasAttribute("data-selected")).toBe(false);
    // another row (an Ended one) moves the mark: still exactly one
    await click(byLabel("Details: Write the release notes"));
    expect(current()).toHaveLength(1);
    expect(current()[0].closest("li")!.dataset.testid ?? current()[0].closest("li")!.getAttribute("data-testid")).toBe("fleet-ended-row");
    expect(current()[0].closest("li")!.className).toContain("bg-fill-active");
    await click(byLabel("Close details"));
    expect(current()).toHaveLength(0);
    expect(qa("[data-selected]")).toHaveLength(0);
  });

  it("a 560–849 px list is two columns: the title takes the rest, a 184px right column holds the status and, under it, the actions", async () => {
    await open();
    const row = q('[data-job="j4"]')!;
    const band = "[@container(min-width:560px)]";
    expect(row.className).toContain(`${band}:[grid-template-columns:minmax(0,1fr)_184px]`);
    expect(row.className).toContain(`${band}:[grid-template-areas:'tt_stat'_'who_acts']`);
    // 620px list − 184px − 16px gap leaves the title 420px (≥ 360); Resume + Open session fit in 184px
    expect(620 - 184 - 16).toBeGreaterThanOrEqual(360);
    const acts = row.querySelector<HTMLElement>("[data-testid='fleet-task-acts']")!;
    expect(acts.className).toContain("_and_(max-width:849px)]:justify-start");
    expect(acts.className).toContain("_and_(max-width:849px)]:-ml-2");
    // narrower (stacked) and wider (four columns) layouts are unchanged
    expect(row.className).toContain("[grid-template-areas:'tt_tt'_'who_who'_'stat_acts']");
    expect(row.className).toContain("[@container(min-width:850px)]:[grid-template-columns:minmax(0,1fr)_160px_230px_200px]");
    const ended = q('[data-testid="fleet-ended-row"]')!;
    expect(ended.className).toContain(`${band}:[grid-template-columns:minmax(0,1fr)_184px]`);
    expect(ended.className).toContain(`${band}:[grid-template-areas:'body_badge'_'body_acts']`);
    expect(ended.className).toContain("[@container(min-width:850px)]:[grid-template-columns:minmax(0,1fr)_160px_230px_200px]");
    expect(ended.querySelector("[data-testid='fleet-ended-acts']")!.className).toContain("_and_(max-width:849px)]:justify-start");
  });

  it("an Ended row reads like a running one: title, the muted sentence, then a smaller all-muted meta line with the agent name in regular weight", async () => {
    await open();
    const body = q('[data-testid="fleet-ended-row"] [data-testid="fleet-ended-body"]')!;
    const kids = [...body.children] as HTMLElement[];
    expect(kids[0].tagName).toBe("BUTTON");
    expect(kids[1].textContent).toBe("Its changes are in the project.");
    expect(kids[1].className).toContain("text-label");
    expect(kids[1].className).toContain("text-text-muted");
    expect(kids[2].textContent).toContain("Dev");
    expect(kids[2].textContent).toContain("mantaui · 40m ago");
    expect(kids[2].className).toContain("text-meta");
    expect(kids[2].className).toContain("text-text-muted");
    const name = kids[2].firstElementChild as HTMLElement;
    expect(name.className).toContain("font-normal");
    expect(name.className).not.toContain("font-medium");
    expect(name.className).not.toContain("text-text ");
  });

  it("the details panel is the shared slide panel: it opens and closes on the Explorer's slide, and is held until the slide has finished", async () => {
    await open();
    const panel = () => q('[data-testid="fleet-details-panel"]')!;
    expect(panel().classList.contains("manta-slide-panel")).toBe(true);
    expect(panel().hasAttribute("data-open")).toBe(false);
    expect(q('[data-testid="fleet-details"]')).toBeNull();
    await click(byLabel("Details: Upgrade the file tree"));
    expect(panel().hasAttribute("data-open")).toBe(true);
    expect(q('[data-testid="fleet-details"]')).toBeTruthy();
    await click(byLabel("Close details"));
    // closing: the slide is running, so the content is still there (and not reachable) …
    expect(panel().hasAttribute("data-open")).toBe(false);
    expect(q('[data-testid="fleet-details"]')?.closest("[inert]")).toBeTruthy();
    // … and gone once it ended (no `transitionend` in jsdom: the fallback timer)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(q('[data-testid="fleet-details"]')).toBeNull();
  });

  it("Details name the model the task ran on, in the catalog's words — a running task and an ended one; none recorded, no row", async () => {
    const models = [{ id: "gpt-6-sol", providerID: "openai", name: "GPT-6 Sol" }];
    const data = tasksData({
      running: [task({ model: "openai/gpt-6-sol" }), task({ jobId: "j3", title: "Upgrade the file tree" })],
      ended: [ended({ model: "openai/gpt-6-sol" }), ended({ jobId: "e2", title: "Write the release notes" })],
    });
    await open({ tasks: read(data) }, { opencodeModels: () => Promise.resolve(models) });
    refreshModelCatalog();
    await h!.flush();
    await h!.flush();
    const modelRow = () => q('[data-testid="fleet-details"] [data-testid="fleet-details-model"]')?.textContent ?? null;
    await click(byLabel("Details: Let Manta hand work to agents more than once per request"));
    expect(modelRow()).toBe("GPT-6 Sol");
    await click(byLabel("Details: Upgrade the file tree"));
    expect(modelRow()).toBeNull();
    await click(byLabel("Details: Give skill trials more disk space"));
    expect(modelRow()).toBe("GPT-6 Sol");
    await click(byLabel("Details: Write the release notes"));
    expect(modelRow()).toBeNull();
  });

  it("Details of a task with nothing recorded about its step show the status alone — no empty line, no checklist placeholder", async () => {
    await open();
    await click(byLabel("Details: Upgrade the file tree"));
    expect(q('[data-testid="fleet-details-now"]')).toBeNull();
    expect(q('[data-testid="fleet-details"]')?.textContent).not.toContain("checklist");
  });

  it("an ended task's Details: its outcome, the sentence and the facts (never the branch)", async () => {
    await open();
    await click(byLabel("Details: Write the release notes"));
    const d = q('[data-testid="fleet-details"]')!;
    expect(d.dataset.kind).toBe("ended");
    expect(d.textContent).toContain("Didn’t finish.");
    expect(d.textContent).toContain("It ran out of time.");
    expect(d.textContent).toContain("6 files changed");
    expect(d.textContent).not.toMatch(/branch/i);
  });

  it("an ended row shows the agent's own line where the box's sentence was, and a short extra line when commands were still running; Details show both", async () => {
    const stillRunning = "Still running when it ended: `npm test` (started 12 min before it ended)";
    await open({ tasks: read(tasksData({ ended: [ended({ jobId: "own", title: "Draft the outreach email", sentence: "draft sent to Ana for review", stillRunning }), ended({ jobId: "plain", title: "Plain one" })] })) });
    const row = q('[data-job="own"]')!;
    expect(row.textContent).toContain("draft sent to Ana for review");
    expect(row.textContent).not.toContain("Its report is in the chat that asked.");
    expect(row.querySelector('[data-testid="fleet-ended-still-running"]')?.textContent).toBe(stillRunning);
    expect(q('[data-job="plain"]')!.querySelector('[data-testid="fleet-ended-still-running"]')).toBeNull();
    await click(byLabel("Details: Draft the outreach email"));
    const d = q('[data-testid="fleet-details"]')!;
    expect(d.textContent).toContain("Ended. draft sent to Ana for review");
    expect(d.querySelector('[data-testid="fleet-details-still-running"]')?.textContent).toBe(stillRunning);
  });

  it("an ended task whose only fact is the branch shows no facts line", async () => {
    await open({ tasks: read(tasksData({ ended: [ended({ facts: "branch agent/dev/x" })] })) });
    await click(byLabel("Details: Give skill trials more disk space"));
    const d = q('[data-testid="fleet-details"]')!;
    expect(d.textContent).not.toMatch(/branch/i);
    expect(d.querySelector('[data-testid="fleet-details-facts"]')).toBeNull();
  });

  it("Stop asks first, in a native dialog with 'Keep running' focused; keeping leaves the task alone", async () => {
    await open();
    await click(byLabel("Details: Upgrade the file tree"));
    await click(byText("Stop task"));
    const dlg = q("dialog")!;
    expect(dlg.hasAttribute("open")).toBe(true);
    expect(dlg.textContent).toContain("Upgrade the file tree");
    await click([...dlg.querySelectorAll("button")].find((b) => b.textContent === "Keep running"));
    expect(api.calls.delegateStop ?? []).toHaveLength(0);
    expect(dlg.hasAttribute("open")).toBe(false);
  });

  it("Stop task stops it, says so, reads again and closes Details; a failure keeps the task running and offers Try again", async () => {
    await open();
    await click(byLabel("Details: Upgrade the file tree"));
    await click(byText("Stop task"));
    await click([...q("dialog")!.querySelectorAll("button")].find((b) => b.textContent === "Stop task"));
    expect(api.calls.delegateStop).toEqual([["j3"]]);
    expect(reload).toHaveBeenCalled();
    expect(q('[role="status"].sr-only')?.textContent).toContain("Stopped: Upgrade the file tree");
    h!.unmount();

    await open({}, { delegateStop: () => Promise.resolve({ ok: false, error: "The box didn't answer" }) });
    await click(byLabel("Details: Upgrade the file tree"));
    await click(byText("Stop task"));
    await click([...q("dialog")!.querySelectorAll("button")].find((b) => b.textContent === "Stop task"));
    expect(q('[data-job="j3"] [data-testid="fleet-task-error"]')?.textContent).toContain("Couldn’t stop it. The box didn't answer");
    expect(q('[data-testid="fleet-details-error"]')?.textContent).toContain("The box didn't answer");
    expect(q('[data-job="j3"]')).toBeTruthy(); // still listed
    await click(byLabel("Try stopping again: Upgrade the file tree"));
    expect(q("dialog")!.hasAttribute("open")).toBe(true);
  });

  it("loading: nothing for 150 ms, then a skeleton", async () => {
    await open({ tasks: read<FleetTasks>(null, { loading: true }) });
    expect(q('[data-testid="fleet-skeleton"]')).toBeNull();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 220));
    });
    expect(q('[data-testid="fleet-skeleton"]')).toBeTruthy();
  });

  it("a first read that failed: a banner with the sentence and Try again, which reads again", async () => {
    await open({ tasks: read<FleetTasks>(null, { error: "The box is busy", updatedAt: null, reload }) });
    const b = q('[data-testid="fleet-banner"]')!;
    expect(b.textContent).toContain("Couldn’t load Fleet.");
    expect(b.textContent).toContain("The box is busy");
    await click(byText("Try again"));
    expect(reload).toHaveBeenCalled();
  });

  it("a refresh that failed keeps the earlier data under a banner that names the last update", async () => {
    const at = new Date(2026, 10, 28, 14, 2).getTime();
    await open({ tasks: read(tasksData(), { refreshError: "busy", updatedAt: at, reload }) });
    expect(q('[data-testid="fleet-banner"]')?.textContent).toContain("Couldn’t refresh Fleet.");
    expect(q('[data-testid="fleet-banner"]')?.textContent).toContain("14:02");
    expect(q('[data-testid="fleet-banner"]')?.getAttribute("role")).toBe("alert");
    expect(qa('[data-testid="fleet-task-row"]')).toHaveLength(4);
  });

  it("box unreachable: a banner with the last report time; every action is disabled with the reason; the data stays", async () => {
    resetStore({ connectionState: { state: "reconnecting", attempt: 2, backoffMs: 1000 } } as never);
    const at = new Date(2026, 10, 28, 14, 2).getTime();
    await open({ tasks: read(tasksData(), { updatedAt: at }) });
    const b = q('[data-testid="fleet-banner"]')!;
    expect(b.textContent).toContain("Can’t reach your box right now.");
    expect(b.textContent).toContain("14:02");
    expect(b.getAttribute("role")).toBe("status");
    for (const label of ["Open session: Upgrade the file tree", "Resume: Add speaker names to transcript exports"]) {
      expect(byLabel(label)!.disabled).toBe(true);
      expect(byLabel(label)!.title).toBe("Unavailable until the box is reachable");
    }
    expect(qa('[data-testid="fleet-task-row"]')).toHaveLength(4);
  });

  it("nothing in progress: an empty state that says what to do; Ended today still shows", async () => {
    await open({ tasks: read(tasksData({ running: [] })) });
    expect(q('[data-testid="fleet-empty"]')?.textContent).toContain("Nothing is being worked on");
    expect(q('[data-testid="fleet-calm"]')).toBeNull();
    expect(qa('[data-testid="fleet-ended-row"]')).toHaveLength(4);
  });

  it("an older box (no such channel) is told to update, not shown an error", async () => {
    await open({ tasks: read<FleetTasks>(null, { unsupported: true }) });
    expect(q('[data-testid="fleet-unsupported"]')?.textContent).toContain("Update the box to see the fleet");
  });

  it("the page's rows sit in a container the columns respond to, not the window", async () => {
    await open();
    const col = q('[data-testid="fleet-column"]')!;
    expect(col.className).toContain("[container-type:inline-size]");
    expect(q('[data-job="j1"]')!.className).toContain("@container(min-width:560px)");
    expect(q('[data-job="j1"]')!.className).toContain("@container(min-width:850px)");
  });

  describe("rows are sessions (spec §5b)", () => {
    const chat = (over: Partial<FleetTask> = {}): FleetTask => ({
      jobId: "",
      rootJobId: "",
      key: "ses_chat",
      kind: "chat",
      sessionId: "ses_chat",
      window: { tmuxSession: "manta", index: 3 },
      title: "Fleet: one row per session",
      oneLiner: "Writing the failing tests for the one-liner",
      agentSlug: "manta",
      project: "mantaui",
      projectName: "mantaui",
      startedAt: NOW - 18 * MIN,
      branch: null,
      askedBy: { by: "you" },
      status: "in-progress",
      pausedAt: null,
      subs: [
        { key: "j1", title: "Build the Fleet fixes", status: "in-progress", jobId: "j1", agentSlug: "dev" },
        { key: "j9", title: "Review the wording", status: "paused-by-you", jobId: "j9", agentSlug: "pd" },
        { key: "ses_sub", title: "Find the pump code", status: "finished", jobId: null, agentSlug: null },
      ],
      ...over,
    });
    const data = () => tasksData({ running: [chat()], ended: [] });

    it("a row draws the session's title and the one-liner under it; the agent is Manta for a plain chat", async () => {
      await open({ tasks: read(data()) });
      const row = q('[data-row="ses_chat"]')!;
      expect(row.textContent).toContain("Fleet: one row per session");
      expect(q('[data-row="ses_chat"] [data-testid="fleet-task-line"]')?.textContent).toBe("Writing the failing tests for the one-liner");
      expect(q('[data-row="ses_chat"] [data-testid="fleet-task-who"]')?.textContent).toContain("Manta");
    });

    it("clicking the line under the title opens Details too — the label a user sees is the whole text block, not only the title", async () => {
      await open({ tasks: read(tasksData({ running: [chat(), task({ oneLiner: "Wiring the sources page" })], ended: [] })) });
      expect(q('[data-testid="fleet-details"]')).toBeNull();
      await click(q('[data-row="ses_chat"] [data-testid="fleet-task-line"]'));
      expect(q('[data-testid="fleet-details"] h2')?.textContent).toBe("Fleet: one row per session");
      await click(q('[data-row="j1"] [data-testid="fleet-task-line"]'));
      expect(q('[data-testid="fleet-details"] h2')?.textContent).toBe("Let Manta hand work to agents more than once per request");
    });

    it("a row without a one-liner draws none", async () => {
      await open({ tasks: read(tasksData({ running: [chat({ oneLiner: "" })], ended: [] })) });
      expect(q('[data-testid="fleet-task-line"]')).toBeNull();
    });

    it("Details lists what runs beneath it as title + status — no Stop on a chat row, Resume on a paused job", async () => {
      await open({ tasks: read(data()) });
      await click(byLabel("Details: Fleet: one row per session"));
      const subs = qa('[data-testid="fleet-details-sub"]');
      expect(subs.map((s) => s.textContent)).toEqual([
        expect.stringContaining("Build the Fleet fixes"),
        expect.stringContaining("Review the wording"),
        expect.stringContaining("Find the pump code"),
      ]);
      expect(subs[0].textContent).toContain("In progress");
      expect(subs[1].textContent).toContain("Paused by you");
      expect(subs[2].textContent).toContain("Finished");
      expect([...q('[data-testid="fleet-details"]')!.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toContain("Stop task");
      await click(byLabel("Resume: Review the wording"));
      expect(api.calls.delegateResume).toEqual([["j9"]]);
    });

    it("Open session on a chat row selects its window; it never asks the box to open a job", async () => {
      const activate = vi.fn(() => Promise.resolve());
      const refresh = vi.fn(() => Promise.resolve());
      resetStore({ usage: [], jobs: {}, jobSkew: {}, drafts: [], connectionState: { state: "connected" }, activateWindow: activate, refresh } as never);
      await open({ tasks: read(data()) });
      await click(byLabel("Open session: Fleet: one row per session"));
      expect(activate).toHaveBeenCalledWith("manta", 3);
      expect(api.calls.delegateOpenSession ?? []).toEqual([]);
    });

    it("a chat row has no row-level Resume or Stop, even when paused (its paused jobs carry the Resume)", async () => {
      await open({ tasks: read(tasksData({ running: [chat({ status: "paused-by-you", pausedAt: NOW - 3_600_000 })], ended: [] })) });
      expect(byLabel("Resume: Fleet: one row per session")).toBeNull();
    });

    it("an Ended row is one per session: the session's title, and Details lists the jobs that ended in it", async () => {
      const e = ended({ jobId: "e1", key: "ses_chat", kind: "chat", sessionId: "ses_chat", window: { tmuxSession: "manta", index: 3 }, title: "Fleet: one row per session", subs: [{ key: "e1", title: "Fix the footer", status: "didnt-finish", jobId: "e1", agentSlug: "dev" }, { key: "e0", title: "Audit the pricing page", status: "finished", jobId: "e0", agentSlug: "dev" }] });
      await open({ tasks: read(tasksData({ running: [], ended: [e] })) });
      await click(byLabel("Details: Fleet: one row per session"));
      expect(qa('[data-testid="fleet-details-sub"]').map((s) => s.textContent)).toEqual([expect.stringContaining("Fix the footer"), expect.stringContaining("Audit the pricing page")]);
      expect(qa('[data-testid="fleet-details-sub"]')[0].textContent).toContain("Didn’t finish");
    });
  });
  // ===== Fleet → Projects overview (docs/superpowers/specs/2026-11-29-fleet-projects-overview.md) =====
  describe("Projects overview", () => {
    const DAY = 86_400_000;
    const proj = (slug: string, name: string, over: Partial<FleetProject> = {}): FleetProject => ({ slug, name, summary: null, lastEnded: null, activeWithin7d: true, ...over });
    const run = (over: Partial<FleetTask> = {}) => task({ project: "mantaui", projectName: "MantaUI", ...over });
    const stored = { state: "ready" as const, text: "The file browser upgrade is about a third done.", writtenAt: NOW - 12 * MIN, phrases: {} as Record<string, string> };
    const overview = (over: Partial<FleetTasks> = {}): FleetTasks => ({
      asOf: NOW,
      running: [
        run({ jobId: "a1", title: "Let Manta hand work to agents more than once per request", startedAt: NOW - 18 * MIN }),
        run({ jobId: "a2", title: "Fix the crash on reopen", startedAt: NOW - 9 * MIN }),
        run({ jobId: "b1", title: "Mock up a simpler agent profile page", agentSlug: "pd", startedAt: NOW - 22 * MIN }),
        run({ jobId: "e1", title: "Upgrade the file tree", project: "ethernal", projectName: "Ethernal", startedAt: NOW - 34 * MIN }),
        run({ jobId: "p1", title: "Split trading settings by market", project: "poly", projectName: "Polymarket-mm", status: "paused-by-you", pausedAt: NOW - DAY }),
      ],
      ended: [ended({ jobId: "x1", title: "Ended earlier today", project: "mantaui", projectName: "MantaUI" })],
      cap: 10,
      full: false,
      projects: [
        proj("mantaui", "MantaUI", { summary: { ...stored, phrases: { a1: "Letting agents take on several jobs at once" } } }),
        proj("ethernal", "Ethernal"),
        proj("capo", "Capo", { summary: { ...stored, text: "Exports now carry speaker names. The last check ran out of time." } }),
        proj("poly", "Polymarket-mm"),
        proj("ronda", "Ronda", { lastEnded: { title: "Pricing page wording", sentence: "Its report is in the chat that asked.", endedAt: NOW - 8 * 3_600_000 } }),
      ],
      ...over,
    });
    const decision = needs({ reviews: [{ jobId: "r1", agentSlug: "dev", project: "capo", name: "Give the audio test more time, or drop it?", finishedAt: NOW - 2 * 3_600_000, filesChanged: 0, branch: null, resultText: "", reason: "Needs a decision", endedBlocked: true }] });
    const sections = () => qa('[data-testid="fleet-project"]');
    const section = (slug: string) => q(`[data-testid="fleet-project"][data-project="${slug}"]`)!;
    const statusOf = (slug: string) => q(`[data-project="${slug}"] [data-testid="fleet-project-status"]`)?.textContent;

    it("AC-1/2/3/5/9: Waiting on you first, then In progress (most running first); every status is a word; idle ones are Quiet lines", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      expect(sections().map((s) => [s.dataset.project, statusOf(s.dataset.project!)])).toEqual([["capo", "Waiting on you"], ["mantaui", "In progress"], ["ethernal", "In progress"]]);
      const quiet = qa('[data-testid="fleet-quiet-row"]');
      expect(quiet.map((r) => r.dataset.project).sort()).toEqual(["poly", "ronda"]);
      expect(q('[data-testid="fleet-quiet-row"][data-project="poly"]')?.textContent).toContain("Paused by you: Split trading settings by market");
      expect(q('[data-testid="fleet-quiet-row"][data-project="ronda"]')?.textContent).toContain("Pricing page wording: its report is in the chat that asked.");
    });

    it("the Quiet heading is just 'Quiet', and no count text sits beside it", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      const h = q('[data-testid="fleet-quiet"] h2')!;
      expect(h.textContent).toBe("Quiet");
      expect(h.parentElement!.textContent).toBe("Quiet");
      expect(text()).not.toMatch(/nothing running/i);
    });

    it("AC-25 (round 3): no Ended today section, no paused or ended row is listed, no <details> on the page", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      const column = q('[data-testid="fleet-column"]')!.textContent!; // (the closed Stop dialog's own text mentions Ended today)
      expect(column).not.toContain("Ended today");
      expect(column).not.toContain("Ended earlier today");
      expect(qa("details")).toHaveLength(0);
      expect(qa('[data-testid="fleet-ended-row"]')).toHaveLength(0);
      expect(qa('[data-testid="fleet-task-row"]')).toHaveLength(0);
      expect(column).not.toMatch(/Resume/);
    });

    it("AC-7/8: the header counts projects, agents and tasks; there is no calm line, with or without a decision", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      expect(q('[data-testid="fleet-header-counts"]')?.textContent).toBe("3 active projects · 2 agents on 4 tasks");
      expect(q('[data-testid="fleet-calm"]')).toBeNull();
      expect(q('[data-testid="fleet-needs-card"]')).toBeNull(); // Projects has its own decisions card (fleet-decisions), not the one-line card of the rows view
      expect(q('[data-testid="fleet-decisions"]')).not.toBeNull();
      h!.unmount();
      await open({ tasks: read(overview()), needs: read(needs()) });
      expect(q('[data-testid="fleet-calm"]')).toBeNull();
      expect(text()).not.toContain("Nothing needs you right now");
    });

    it("AC-10/11/12/13: the summary with its time, or the factual line with a state note; a stored summary keeps showing under a newer attempt", async () => {
      const t = overview();
      await open({ tasks: read(t), needs: read(decision) });
      expect(q('[data-project="mantaui"] [data-testid="fleet-summary"]')?.textContent).toContain("The file browser upgrade is about a third done.");
      expect(q('[data-project="mantaui"] [data-testid="fleet-summary-by"]')?.textContent).toBe("Updated 12 minutes ago");
      // nothing stored, being written
      h!.unmount();
      await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: { state: "writing", text: null, writtenAt: null, phrases: {} } }), proj("ethernal", "Ethernal")] })), needs: read(needs()) });
      expect(q('[data-project="mantaui"] [data-testid="fleet-summary"]')?.textContent).toContain("2 agents are working on this project. 1 task finished today.");
      expect(q('[data-project="mantaui"] [data-testid="fleet-summary"]')?.textContent).toContain("Writing a fresh summary…");
      // no summary yet at all: the factual line, no state note
      expect(q('[data-project="ethernal"] [data-testid="fleet-summary"]')?.textContent).toBe("1 agent is working on this project.");
      // failed, nothing stored
      h!.unmount();
      await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: { state: "failed", text: null, writtenAt: null, phrases: {} } })] })), needs: read(needs()) });
      expect(q('[data-project="mantaui"] [data-testid="fleet-summary"]')?.textContent).toContain("Couldn’t write a summary just now. Manta tries again in a few minutes.");
      // stored + a newer attempt failed or writing: the stored text and time keep showing
      for (const state of ["writing", "failed"] as const) {
        h!.unmount();
        await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: { ...stored, state } })] })), needs: read(needs()) });
        expect(q('[data-project="mantaui"] [data-testid="fleet-summary"]')?.textContent).toContain("The file browser upgrade is about a third done.");
        expect(q('[data-project="mantaui"] [data-testid="fleet-summary-by"]')?.textContent).toBe("Updated 12 minutes ago");
      }
    });

    it("Working now: the timer counts from the row's real start; a row with no start (null, 0 or in the future) shows no timer, never 498897h27m", async () => {
      const rows = [
        run({ jobId: "ok", title: "Real start", startedAt: NOW - 18 * MIN }),
        run({ jobId: "nul", title: "No start", startedAt: null }),
        run({ jobId: "zero", title: "Zero start", startedAt: 0 }),
        run({ jobId: "fut", title: "Future start", startedAt: NOW + 5 * MIN }),
      ];
      await open({ tasks: read(overview({ running: rows, projects: [proj("mantaui", "MantaUI")] })), needs: read(needs()) });
      const timer = (key: string) => q(`[data-row="${key}"] [data-testid="fleet-working-timer"]`);
      expect(timer("ok")?.textContent).toBe("18m");
      for (const key of ["nul", "zero", "fut"]) {
        expect(q(`[data-row="${key}"]`)).not.toBeNull();
        expect(timer(key)).toBeNull();
      }
      expect(text()).not.toMatch(/\d{5,}h/);
    });

    it("Working now: a phrase ending in a separator (a routine's title cut before its date) shows no trailing separator", async () => {
      const rows = [run({ jobId: "rt", title: "Routine · Daily ronda pulse · ", startedAt: NOW - 2 * MIN })];
      await open({ tasks: read(overview({ running: rows, projects: [proj("mantaui", "MantaUI")] })), needs: read(needs()) });
      expect(q('[data-row="rt"] button')?.textContent).toBe("Routine · Daily ronda pulse");
    });

    it("the line under the summary is 'Updated …' in full words, 'Updated just now' under a minute, with no 'Summary by Manta'", async () => {
      for (const [age, label] of [[20_000, "Updated just now"], [9 * MIN, "Updated 9 minutes ago"], [2 * 3_600_000, "Updated 2 hours ago"]] as const) {
        await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: { ...stored, writtenAt: NOW - age } })] })), needs: read(needs()) });
        expect(q('[data-project="mantaui"] [data-testid="fleet-summary-by"]')?.textContent).toBe(label);
        expect(text()).not.toContain("Summary by Manta");
        h!.unmount();
      }
    });

    it("AC-14: status, decision card and Working now show whatever the summary state is", async () => {
      await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: { state: "writing", text: null, writtenAt: null, phrases: {} } }), proj("capo", "Capo", { summary: { state: "failed", text: null, writtenAt: null, phrases: {} } })] })), needs: read(decision) });
      expect(statusOf("capo")).toBe("Waiting on you");
      expect(section("capo").textContent).toContain("Give the audio test more time, or drop it?");
      expect(section("mantaui").textContent).toContain("Dev");
      expect(section("mantaui").textContent).toContain("Let Manta hand work to agents more than once per request");
    });

    it("AC-23: Working now lists the agent once (name only), then one line per task — phrase else title, how long, Open session; no 'tasks at once' text", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      const w = section("mantaui").querySelector<HTMLElement>('[data-testid="fleet-working"]')!;
      const agents = [...w.querySelectorAll<HTMLElement>('[data-testid="fleet-working-agent"]')];
      expect(agents.map((a) => a.querySelector('[data-testid="fleet-working-name"]')?.textContent)).toEqual(["Dev", "Product Designer"]);
      const lines = [...agents[0].querySelectorAll<HTMLElement>('[data-testid="fleet-working-line"]')];
      expect(lines.map((l) => l.querySelector("button")?.textContent)).toEqual(["Fix the crash on reopen", "Letting agents take on several jobs at once"]);
      expect(lines[0].textContent).toContain("9m");
      expect(text()).not.toMatch(/tasks at once/i);
      expect(w.textContent!.match(/Dev/g)).toHaveLength(1);
    });

    it("AC-23: a phrase opens that task's Details; Open session opens its session", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      await click(byLabel("Details: Fix the crash on reopen"));
      expect(q('[data-testid="fleet-details"]')?.textContent).toContain("Fix the crash on reopen");
      await click(byLabel("Open session: Fix the crash on reopen"));
      expect(api.calls.delegateOpenSession).toEqual([[{ jobId: "a2" }]]);
    });

    it("AC-23: with nothing running the project names itself in the sentence (the user's wording)", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      expect(section("capo").textContent).toContain("Nobody is working on Capo right now — it’s waiting on your decision.");
      expect(text()).not.toContain("No one is working");
      h!.unmount();
      await open({ tasks: read(overview({ running: [], projects: [proj("mantaui", "MantaUI")] })), needs: read(needs({ reviews: [{ ...decision.reviews[0], project: "mantaui" }] })) });
      expect(section("mantaui").textContent).toContain("Nobody is working on MantaUI right now — it’s waiting on your decision.");
    });

    it("AC-24: the decision card names the newest decision, who waits and 'and N more'; Review → opens Needs you", async () => {
      const second = { ...decision.reviews[0], jobId: "r2", name: "Older ask", finishedAt: NOW - 5 * 3_600_000 };
      await open({ tasks: read(overview()), needs: read(needs({ reviews: [decision.reviews[0], second] })) });
      const card = q('[data-project="capo"] [data-testid="fleet-decision"]')!;
      expect(card.textContent).toContain("Give the audio test more time, or drop it?");
      expect(card.textContent).toContain("Dev is waiting for your decision · 2h ago · and 1 more");
      await click(card);
      expect(onOpenNeeds).toHaveBeenCalledTimes(1);
    });

    it("AC-4: an open question never changes the status; its line has Answer → to Needs you; none for a project without a section", async () => {
      const question = { id: "tq1", project: "ethernal", state: "open", askedAt: NOW - 6 * MIN, questions: [{ question: "Should Dev rebuild search-as-you-type?", options: [], multiple: false }] } as never;
      await open({ tasks: read(overview()), needs: read(needs({ questions: [question] })) });
      expect(statusOf("ethernal")).toBe("In progress");
      const line = q('[data-project="ethernal"] [data-testid="fleet-question"]')!;
      expect(line.textContent).toContain("Open question, work carries on: Should Dev rebuild search-as-you-type?");
      await click(byText("Answer →"));
      expect(onOpenNeeds).toHaveBeenCalledTimes(1);
      h!.unmount();
      const forQuiet = { id: "tq2", project: "ronda", state: "open", askedAt: NOW, questions: [{ question: "Hidden question?", options: [], multiple: false }] } as never;
      await open({ tasks: read(overview()), needs: read(needs({ questions: [forQuiet] })) });
      expect(text()).not.toContain("Hidden question?");
    });

    it("AC-26/27: rows with no project sit under 'Not in a project' (no summary); a decision with no project is a row of the decisions card, with no project name", async () => {
      const loose = task({ jobId: "l1", title: "Loose task", project: null, projectName: null });
      const ask = { id: "cq", slug: "pd", agentName: "Product Designer", sessionId: "s", question: "Which colour?", options: [], askedAt: NOW - 3 * MIN };
      await open({ tasks: read(overview({ running: [loose] , projects: [] })), needs: read(needs({ chatQuestions: [ask] })) });
      const top = q('[data-testid="fleet-decisions"]')!;
      expect(top.textContent).toContain("1 decision is waiting for you");
      expect(top.textContent).toContain("Which colour?");
      expect(top.textContent).toContain("Product Designer · 3 minutes ago");
      expect(q('[data-testid="fleet-untied"]')).toBeNull(); // the old "Not tied to a project" section is this card now
      expect(top.compareDocumentPosition(q('[data-testid="fleet-project-none"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(q('[data-testid="fleet-project-none"]')?.textContent).toContain("Not in a project");
      expect(q('[data-testid="fleet-project-none"]')?.textContent).toContain("Loose task");
      expect(q('[data-testid="fleet-project-none"] [data-testid="fleet-summary"]')).toBeNull();
      expect(q('[data-testid="fleet-empty"]')).toBeNull();
    });

    it("zero sections: the empty state, then Quiet; header empty", async () => {
      await open({ tasks: read(overview({ running: [], projects: [proj("ronda", "Ronda", { lastEnded: { title: "Pricing page wording", sentence: "Its report is in the chat that asked.", endedAt: NOW - 8 * 3_600_000 } })] })), needs: read(needs()) });
      expect(q('[data-testid="fleet-empty"]')?.textContent).toContain("No project is active");
      expect(q('[data-testid="fleet-header-counts"]')).toBeNull();
      expect(q('[data-testid="fleet-quiet-row"]')?.textContent).toContain("Ronda");
    });

    it("AC-30: an older box (no `projects`) shows today's grouped rows exactly as before", async () => {
      await open({ tasks: read(tasksData()) });
      expect(qa('[data-testid="fleet-group"]').map((g) => g.dataset.group)).toEqual(["mantaui", "ethernal", "capo"]);
      expect(qa('[data-testid="fleet-project"]')).toHaveLength(0);
    });

    it("the Agents view is unchanged even on a box that sends `projects`", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      await click(byText("Agents"));
      expect(qa('[data-testid="fleet-group"]').map((g) => g.dataset.group)).toEqual(["dev", "pd"]);
      expect(text()).toContain("Ended today");
    });

    it("AC-31: with the box unreachable, Open session is disabled with the reason as its title", async () => {
      resetStore({ usage: [], jobs: {}, jobSkew: {}, drafts: [], connectionState: { state: "disconnected" } } as never);
      await open({ tasks: read(overview()), needs: read(decision) });
      const b = byLabel("Open session: Fix the crash on reopen")!;
      expect(b.disabled).toBe(true);
      expect(b.title).toBe("Unavailable until the box is reachable");
    });

    // ----- round 7/8: title and short summary (spec §13; the More details disclosure is gone) -----
    const SHORT = "Exports now carry speaker names. The audio test is waiting for your call.";
    const BULLETS = ["Decision waiting: more time for the audio check, or drop it?", "Speaker names now appear in every export.", "A weekly dependency check runs on Friday at 9:00."];
    const v2 = (over: Partial<NonNullable<FleetProject["summary"]>> = {}): NonNullable<FleetProject["summary"]> => ({ state: "ready", text: SHORT, title: "Speaker names done; audio check waits on you", short: SHORT, details: BULLETS, writtenAt: NOW - 12 * MIN, phrases: {}, ...over });
    const v2overview = (over: Partial<FleetTasks> = {}) => overview({ projects: [proj("mantaui", "MantaUI", { summary: v2({ title: "Two agent features ready to ship" }) }), proj("ethernal", "Ethernal"), proj("capo", "Capo", { summary: v2() }), proj("poly", "Polymarket-mm"), proj("ronda", "Ronda")], ...over });
    const before = (a: Element | null, b: Element | null) => !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const more = (slug: string) => q(`[data-project="${slug}"] details[data-testid="fleet-more"]`) as HTMLDetailsElement | null;

    it("AC-33: a stored v2 entry shows, in order: title, short summary, then the decision card and Working now — no More details, however many bullets the box sent", async () => {
      await open({ tasks: read(v2overview()), needs: read(decision) });
      const sec = section("capo");
      const title = sec.querySelector('[data-testid="fleet-title"]');
      const short = sec.querySelector('[data-testid="fleet-short"]');
      const by = sec.querySelector('[data-testid="fleet-summary-by"]');
      const card = sec.querySelector('[data-testid="fleet-decision"]');
      const working = sec.querySelector('[data-testid="fleet-working"]');
      expect(title?.textContent).toBe("Speaker names done; audio check waits on you");
      expect(short?.textContent).toBe(SHORT);
      expect(by?.textContent).toBe("Updated 12 minutes ago");
      expect(before(sec.querySelector("h2"), title)).toBe(true);
      expect(before(title, short)).toBe(true);
      expect(sec.querySelector('[data-testid="fleet-summary"] [data-testid="fleet-summary-by"]')).toBeNull(); // nothing sits under the summary
      expect(before(short, card)).toBe(true);
      expect(before(card, working)).toBe(true);
      // nothing but the title and the short summary in the summary column: no second paragraph, no disclosure, none of the bullets
      expect([...sec.querySelector('[data-testid="fleet-summary"]')!.children].map((c) => c.getAttribute("data-testid"))).toEqual(["fleet-title", "fleet-short"]);
      expect(sec.querySelectorAll("details")).toHaveLength(0);
      expect(sec.textContent).not.toContain("More details");
      for (const b of BULLETS) expect(sec.textContent).not.toContain(b);
      // the title is a styled paragraph, not a heading: the project's name stays the section's heading
      expect(title?.tagName).toBe("P");
      expect([...sec.querySelectorAll("h1,h2,h3,h4")].map((e) => e.textContent)).not.toContain("Speaker names done; audio check waits on you");
    });

    it("round 9: 'Updated …' is the last item of the project's heading row (right-aligned), for a titled and an untitled summary; with nothing stored there is none", async () => {
      await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: stored }), proj("capo", "Capo", { summary: v2() }), proj("ethernal", "Ethernal", { summary: { state: "writing", text: null, writtenAt: null, phrases: {} } })] })), needs: read(decision) });
      for (const slug of ["mantaui", "capo"]) {
        const row = section(slug).querySelector("h2")!.parentElement!;
        const by = row.querySelector<HTMLElement>('[data-testid="fleet-summary-by"]')!;
        expect(by.textContent).toBe("Updated 12 minutes ago");
        // the label sits at the right end of the row (a box without the refresh icon: it is the last item itself; with it: inside the right-hand group)
        expect((row.lastElementChild as HTMLElement).contains(by)).toBe(true);
        expect((row.lastElementChild as HTMLElement).className).toContain("ml-auto");
        expect(by.className).toContain("text-meta");
        expect(by.className).toContain("text-text-muted");
        expect(by.getAttribute("title")).toBeNull(); // only the relative freshness, no "by Manta" attribution
        expect(section(slug).querySelectorAll('[data-testid="fleet-summary-by"]')).toHaveLength(1);
      }
      expect(section("ethernal").querySelector('[data-testid="fleet-summary-by"]')).toBeNull();
    });

    it("round 9: the type hierarchy — name 17/600, headline 15/500, summary 14 muted, 'Working now' medium weight; the rule is above each project", async () => {
      await open({ tasks: read(v2overview()), needs: read(decision) });
      const sec = section("capo");
      const cls = (sel: string) => sec.querySelector(sel)!.className;
      expect(section("mantaui").className).toContain("border-t"); // (capo is first: it has no rule — see review 2)
      expect(section("mantaui").className).toContain("pt-5");
      expect(sec.className).toContain("pt-5");
      expect(sec.querySelector("h2")!.parentElement!.className).not.toContain("border-b");
      expect(sec.querySelector("h2")!.className).toContain("text-title");
      expect(cls('[data-testid="fleet-title"]')).toContain("text-prose");
      expect(cls('[data-testid="fleet-title"]')).toContain("font-medium");
      expect(cls('[data-testid="fleet-title"]')).not.toMatch(/font-semibold|text-\[17px\]|tracking-/);
      expect(cls('[data-testid="fleet-short"]')).toContain("text-body");
      expect(cls('[data-testid="fleet-short"]')).toContain("text-text-muted");
      expect(cls('[data-testid="fleet-short"]')).not.toContain("text-prose");
      const workingLabel = sec.querySelector('[data-testid="fleet-working"] h3')!.className;
      expect(workingLabel).toContain("font-medium");
      expect(workingLabel).not.toContain("font-semibold");
      expect(workingLabel).toContain("mb-1");
      expect(sec.parentElement!.className).toContain("gap-4");
    });

    it("round 9: a little more air above the open-question line (mt-4)", async () => {
      const q9 = { id: "tq_1", project: "mantaui", state: "open", askedAt: NOW - 6 * MIN, questions: [{ question: "Should Dev rebuild search?", options: [], multiple: false }] } as never;
      await open({ tasks: read(overview()), needs: read(needs({ questions: [q9] })) });
      expect(q('[data-project="mantaui"] [data-testid="fleet-question"]')?.className).toContain("mt-4");
    });

    it("AC-33: no bullets → no More details; the title and short summary still show", async () => {
      await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: v2({ details: [] }) }), proj("ethernal", "Ethernal")] })), needs: read(needs()) });
      expect(q('[data-project="mantaui"] [data-testid="fleet-title"]')?.textContent).toBeTruthy();
      expect(more("mantaui")).toBeNull();
      expect(qa("details")).toHaveLength(0);
    });

    it("AC-34: a summary with no title (an older box, or written by version 1) renders `text` exactly as before: no title, no More details", async () => {
      await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: { state: "ready", text: "The file browser upgrade is about a third done.", writtenAt: NOW - 12 * MIN, phrases: {} } }), proj("ethernal", "Ethernal", { summary: v2({ title: null, details: ["Ignored without a title."] }) })] })), needs: read(needs()) });
      for (const slug of ["mantaui", "ethernal"]) {
        expect(q(`[data-project="${slug}"] [data-testid="fleet-title"]`)).toBeNull();
        expect(more(slug)).toBeNull();
      }
      expect(q('[data-project="mantaui"] [data-testid="fleet-summary"]')?.textContent).toBe("The file browser upgrade is about a third done.");
      expect(q('[data-project="mantaui"] [data-testid="fleet-summary-by"]')?.textContent).toBe("Updated 12 minutes ago");
      expect(q('[data-project="ethernal"] [data-testid="fleet-summary"]')?.textContent).toContain(SHORT);
    });

    it("AC-35: nothing stored and writing / failed → the factual line and its note, no title, no More details; a stored v2 entry keeps showing under a newer attempt", async () => {
      await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: { state: "writing", text: null, title: null, short: null, details: [], writtenAt: null, phrases: {} } }), proj("ethernal", "Ethernal", { summary: { state: "failed", text: null, title: null, short: null, details: [], writtenAt: null, phrases: {} } })] })), needs: read(needs()) });
      expect(q('[data-project="mantaui"] [data-testid="fleet-summary"]')?.textContent).toContain("Writing a fresh summary…");
      expect(q('[data-project="ethernal"] [data-testid="fleet-summary"]')?.textContent).toContain("Couldn’t write a summary just now.");
      expect(qa('[data-testid="fleet-title"]')).toHaveLength(0);
      expect(qa("details")).toHaveLength(0);
      for (const state of ["writing", "failed"] as const) {
        h!.unmount();
        await open({ tasks: read(overview({ projects: [proj("mantaui", "MantaUI", { summary: v2({ state }) })] })), needs: read(needs()) });
        expect(q('[data-project="mantaui"] [data-testid="fleet-title"]')?.textContent).toBe("Speaker names done; audio check waits on you");
        expect(q('[data-project="mantaui"] [data-testid="fleet-short"]')?.textContent).toBe(SHORT);
        expect(more("mantaui")).toBeNull();
        expect(q('[data-project="mantaui"] [data-testid="fleet-summary-by"]')?.textContent).toContain("Updated 12 minutes ago");
      }
    });

    it("AC-42/AC-41: a Quiet project's line is its title (not the short summary or the bullets); a project with only scheduled work is listed under Quiet and never gets a section", async () => {
      await open({ tasks: read(overview({ running: [], projects: [proj("lease", "Leasebot", { activeWithin7d: false, scheduled: true, summary: v2({ title: "A dependency check runs on Friday", writtenAt: NOW - 3 * MIN }) }), proj("idle", "Idle", { activeWithin7d: false })] })), needs: read(needs()) });
      expect(qa('[data-testid="fleet-project"]')).toHaveLength(0);
      const row = q('[data-testid="fleet-quiet-row"][data-project="lease"]')!;
      expect(row.textContent).toContain("Leasebot");
      expect(row.textContent).toContain("A dependency check runs on Friday");
      expect(row.textContent).not.toContain(SHORT);
      expect(row.textContent).not.toContain(BULLETS[0]);
      expect(row.querySelector("details")).toBeNull();
      expect(q('[data-testid="fleet-quiet-row"][data-project="idle"]')).toBeNull();
    });

    it("fix 5: with several tasks under one agent each line carries the small dot and a 12 px indent; a single task has neither", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      const dev = [...section("mantaui").querySelectorAll<HTMLElement>('[data-testid="fleet-working-agent"]')][0];
      const multi = [...dev.querySelectorAll<HTMLElement>('[data-testid="fleet-working-line"]')];
      expect(multi).toHaveLength(2);
      for (const li of multi) {
        expect(li.dataset.marker).toBe("dot");
        expect(li.className).toContain("pl-3");
        expect(li.className).toContain("before:h-[5px]");
        expect(li.className).toContain("before:w-[5px]");
        expect(li.className).toContain("before:rounded-full");
        expect(li.className).toContain("before:bg-text-faint");
        expect(li.className).toContain("before:top-[14px]");
      }
      const single = q('[data-project="mantaui"] [data-testid="fleet-working-agent"]:nth-of-type(2) [data-testid="fleet-working-line"]')!;
      expect(single.dataset.marker).toBeUndefined();
      expect(single.className).not.toContain("pl-3");
      expect(single.className).not.toContain("before:rounded-full");
    });

    it("review 2: no divider above the first project, with or without the decisions card above it (the card keeps its own spacing); later projects keep theirs", async () => {
      await open({ tasks: read(overview()), needs: read(needs()) });
      const [first, ...rest] = sections();
      expect(first.className).not.toContain("border-t");
      expect(rest.length).toBeGreaterThan(0);
      for (const sec of rest) expect(sec.className).toContain("border-t");
      h!.unmount();
      await open({ tasks: read(overview()), needs: read(decision) });
      expect(q('[data-testid="fleet-decisions"]')).not.toBeNull();
      expect(sections()[0].className).not.toContain("border-t");
      for (const sec of sections().slice(1)) expect(sec.className).toContain("border-t");
    });

    it("review 4: In progress uses the sidebar's blue pulsing running dot (the shared SessionDot), not a green one", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      const st = q('[data-project="mantaui"] [data-testid="fleet-project-status"]')!;
      const dot = st.querySelector('[data-testid="session-dot"]') as HTMLElement;
      expect(dot).not.toBeNull();
      expect(dot.dataset.status).toBe("run");
      for (const c of ["bg-accent", "animate-pulse", "ring-accent-bg"]) expect(dot.className).toContain(c);
      expect(dot.className).not.toContain("bg-ok");
      expect(st.textContent).toBe("In progress");
      // the same markup the sidebar row draws
      expect(renderToStaticMarkup(<SessionRow status="run" name="x" />)).toContain(`class="${dot.className}"`);
    });

    it("review 1: a task dot is centred on its line's first line (not near the top)", async () => {
      await open({ tasks: read(overview()), needs: read(needs()) });
      const several = q('[data-project="mantaui"] [data-testid="fleet-working-line"][data-marker="dot"]')!;
      // the text's first line is centred 14px down (a 28px target, 5px padding + a 17.9px line); the dot's centre is 14px down too
      const line = several.querySelector("button")!;
      expect(line.className).toContain("items-start");
      expect(line.className).toContain("py-[5px]");
      expect(several.className).toContain("before:top-[14px]");
      expect(several.className).toContain("before:-translate-y-1/2");
      expect(several.className).toContain("pl-3");
      expect(several.className).not.toContain("before:top-[7px]");
    });

    describe("compact layout (about half the spacing, on the existing scale)", () => {
      it("a Working now line has no 'Open session' button: a small icon button after the timing does the same, with its name and tooltip", async () => {
        await open({ tasks: read(overview()), needs: read(decision) });
        const line = section("mantaui").querySelector<HTMLElement>('[data-testid="fleet-working-line"]')!;
        expect([...line.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["Fix the crash on reopen", ""]);
        const icon = byLabel("Open session: Fix the crash on reopen")!;
        expect(icon.textContent?.trim()).toBe("");
        expect(icon.title).toBe("Open session");
        expect(icon.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
        expect(icon.querySelector("svg")?.getAttribute("class")).toContain("lucide-external-link");
        const timer = line.querySelector('[data-testid="fleet-working-timer"]')!;
        expect(before(timer, icon)).toBe(true);
        expect(timer.parentElement).toBe(icon.parentElement);
        expect(icon.parentElement!.lastElementChild).toBe(icon);
        await click(icon);
        expect(api.calls.delegateOpenSession).toEqual([[{ jobId: "a2" }]]);
      });

      it("a line that cannot be opened gets no icon", async () => {
        // a row with neither a window nor a job has nothing to open (the old button was not drawn either)
        await open({ tasks: read(overview({ running: [run({ jobId: "", key: "ses_nowin", kind: "chat", window: null, title: "A chat with no window", startedAt: NOW - 5 * MIN })] })), needs: read(decision) });
        const line = section("mantaui").querySelector<HTMLElement>('[data-testid="fleet-working-line"]')!;
        expect(line.textContent).toContain("A chat with no window");
        expect(line.querySelectorAll("button")).toHaveLength(1);
        expect(section("mantaui").querySelector('button[aria-label^="Open session"]')).toBeNull();
      });

      it("Working now sits 12px (mt-3, was mt-6) under what is above it", async () => {
        await open({ tasks: read(v2overview()), needs: read(decision) });
        const working = section("capo").querySelector<HTMLElement>('[data-testid="fleet-working"]')!;
        expect(working.className).toContain("mt-3");
        expect(working.className).not.toContain("mt-6");
      });

      it("the space above each project's divider is 16px (gap-4, was gap-8); the rule and the padding under it stay", async () => {
        await open({ tasks: read(v2overview()), needs: read(decision) });
        expect(section("mantaui").parentElement!.className).toContain("gap-4");
        expect(section("mantaui").parentElement!.className).not.toContain("gap-8");
        expect(section("mantaui").className).toContain("border-t");
        expect(section("mantaui").className).toContain("pt-5");
      });
    });

    it("fix 6: the Waiting on you label uses the circle-with-! icon Needs you uses (lucide alert-circle, size 13)", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      const svg = q('[data-project="capo"] [data-testid="fleet-project-status"] svg')!;
      expect(svg.getAttribute("class")).toContain("lucide-circle-alert");
      expect(svg.getAttribute("width")).toBe("13");
      expect(svg.getAttribute("height")).toBe("13");
      expect(svg.getAttribute("class")).not.toContain("lucide-hand");
    });

    describe("the refresh icon next to 'Updated …'", () => {
      const withRefresh = (over: Partial<FleetTasks> = {}) => overview({ summaryRefresh: true, ...over });
      const btn = (slug: string) => section(slug).querySelector<HTMLButtonElement>('button[aria-label="Refresh summary"]');
      const deferred = <T,>() => {
        let resolve!: (v: T) => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
        return { promise, resolve, reject };
      };

      it("is offered once per project section on a box that can refresh — also with nothing stored yet — and not on Quiet lines or 'Not in a project'", async () => {
        await open({ tasks: read(withRefresh()), needs: read(decision) }, { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: true }) });
        expect(qa('button[aria-label="Refresh summary"]')).toHaveLength(3);
        for (const slug of ["capo", "mantaui", "ethernal"]) expect(btn(slug)).toBeTruthy();
        expect(btn("ethernal")!.closest('[data-testid="fleet-project"]')!.querySelector('[data-testid="fleet-summary-by"]')).toBeNull();
        expect(q('[data-testid="fleet-quiet"] button[aria-label="Refresh summary"]')).toBeNull();
      });

      it("sits on the heading row right after 'Updated …', muted, as small as that text, with a tooltip", async () => {
        await open({ tasks: read(withRefresh()), needs: read(decision) }, { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: true }) });
        const b = btn("mantaui")!;
        const row = section("mantaui").querySelector("h2")!.parentElement!;
        const by = row.querySelector('[data-testid="fleet-summary-by"]')!;
        expect(row.contains(b)).toBe(true);
        expect(by.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(b.title).toBe("Refresh summary");
        expect(b.className).toContain("text-text-faint");
        expect(b.querySelector("svg")?.getAttribute("width")).toBe("12");
      });

      it("is not drawn on a box that can't refresh (older box), nor when the client has no such call", async () => {
        await open({ tasks: read(overview()), needs: read(decision) }, { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: true }) });
        expect(qa('button[aria-label="Refresh summary"]')).toHaveLength(0);
        h!.unmount();
        await open({ tasks: read(withRefresh()), needs: read(decision) });
        const { api: a2 } = installMockApi({ agentsList: () => Promise.resolve(AGENTS) }, { absent: ["agentsProjectSummaryRefresh"] });
        void a2;
        h!.unmount();
        h = mount(<FleetPage tasks={read(withRefresh())} needs={read(decision)} onOpenNeeds={onOpenNeeds} />);
        await h.flush();
        await h.flush();
        expect(qa('button[aria-label="Refresh summary"]')).toHaveLength(0);
      });

      it("a press asks the box for that project; while it writes the icon spins (not under reduced motion), says 'Writing…' for reduced motion, and the button is disabled", async () => {
        const d = deferred<{ ok: true }>();
        await open({ tasks: read(withRefresh(), { reload }), needs: read(decision) }, { agentsProjectSummaryRefresh: () => d.promise });
        await click(btn("mantaui"));
        expect(api.calls.agentsProjectSummaryRefresh).toEqual([[{ slug: "mantaui" }]]);
        const b = btn("mantaui")!;
        expect(b.disabled).toBe(true);
        expect(b.querySelector("svg")?.getAttribute("class")).toContain("motion-safe:animate-spin");
        expect(b.querySelector("svg")?.getAttribute("class")).not.toMatch(/(^|\s)animate-spin/);
        const note = section("mantaui").querySelector<HTMLElement>('[data-testid="fleet-summary-writing"]')!;
        expect(note.textContent).toBe("· Writing…"); // mantaui shows "Updated …": the word follows it after a dot
        expect(note.className).toContain("motion-reduce:inline");
        expect(note.className).toContain("hidden");
        // another project's button is untouched
        expect(btn("ethernal")!.disabled).toBe(false);
        await act(async () => d.resolve({ ok: true }));
        await h!.flush();
        expect(btn("mantaui")!.disabled).toBe(false);
        expect(section("mantaui").querySelector('[data-testid="fleet-summary-writing"]')).toBeNull();
      });

      it("reduced-motion 'Writing…' reads as part of the date line ('Updated … · Writing…') when 'Updated …' is shown, and stands alone when there is none", async () => {
        const d = deferred<{ ok: true }>();
        await open({ tasks: read(withRefresh(), { reload }), needs: read(decision) }, { agentsProjectSummaryRefresh: () => d.promise });
        await click(btn("mantaui"));
        const row = section("mantaui").querySelector("h2")!.parentElement!;
        expect(row.querySelector('[data-testid="fleet-summary-by"]')?.textContent).toBe("Updated 12 minutes ago");
        expect(section("mantaui").querySelector('[data-testid="fleet-summary-writing"]')?.textContent).toBe("· Writing…");
        // ethernal has no stored summary, so no "Updated …": no dot in front
        await click(btn("ethernal"));
        expect(section("ethernal").querySelector('[data-testid="fleet-summary-by"]')).toBeNull();
        expect(section("ethernal").querySelector('[data-testid="fleet-summary-writing"]')?.textContent).toBe("Writing…");
        await act(async () => d.resolve({ ok: true }));
      });

      it("a failure line goes away when the box next writes that project's summary itself (a newer 'Updated'), stays while the time is the same, and only for that project", async () => {
        const failing = { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: false as const, error: "Couldn’t write a new summary. The model refused: out of credit." }) };
        const tasksFor = (mantaAt: number, capoAt: number) => withRefresh({ projects: [proj("mantaui", "MantaUI", { summary: { ...stored, writtenAt: mantaAt } }), proj("capo", "Capo", { summary: { ...stored, writtenAt: capoAt } }), proj("ethernal", "Ethernal")] });
        await open({ tasks: read(tasksFor(NOW - 12 * MIN, NOW - 30 * MIN), { reload }), needs: read(decision) }, failing);
        await click(btn("mantaui"));
        await click(btn("capo"));
        const err = (slug: string) => section(slug).querySelector('[data-testid="fleet-summary-refresh-error"]');
        expect(err("mantaui")).toBeTruthy();
        expect(err("capo")).toBeTruthy();
        // a read with the very same times (the fleet moved on, nothing was written): the reasons stay
        h!.rerender(<FleetPage tasks={read(tasksFor(NOW - 12 * MIN, NOW - 30 * MIN), { reload })} needs={read(decision)} onOpenNeeds={onOpenNeeds} />);
        await h!.flush();
        expect(err("mantaui")).toBeTruthy();
        // the box wrote Manta's summary on its own: its reason goes, "Updated just now" is not left over a failure; Capo's stays
        h!.rerender(<FleetPage tasks={read(tasksFor(NOW - 5_000, NOW - 30 * MIN), { reload })} needs={read(decision)} onOpenNeeds={onOpenNeeds} />);
        await h!.flush();
        expect(section("mantaui").querySelector('[data-testid="fleet-summary-by"]')?.textContent).toBe("Updated just now");
        expect(err("mantaui")).toBeNull();
        expect(err("capo")).toBeTruthy();
      });

      it("a failure on a project with nothing stored goes once the box has written a first summary", async () => {
        const failing = { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: false as const, error: "No model is available to write the summary just now." }) };
        await open({ tasks: read(withRefresh(), { reload }), needs: read(decision) }, failing);
        await click(btn("ethernal"));
        expect(section("ethernal").querySelector('[data-testid="fleet-summary-refresh-error"]')).toBeTruthy();
        h!.rerender(<FleetPage tasks={read(withRefresh({ projects: [proj("mantaui", "MantaUI", { summary: stored }), proj("ethernal", "Ethernal", { summary: { ...stored, writtenAt: NOW - 1_000 } })] }), { reload })} needs={read(decision)} onOpenNeeds={onOpenNeeds} />);
        await h!.flush();
        expect(section("ethernal").querySelector('[data-testid="fleet-summary-refresh-error"]')).toBeNull();
      });

      it("a second press while it writes does nothing more", async () => {
        const d = deferred<{ ok: true }>();
        await open({ tasks: read(withRefresh(), { reload }), needs: read(decision) }, { agentsProjectSummaryRefresh: () => d.promise });
        await click(btn("mantaui"));
        await click(btn("mantaui"));
        expect(api.calls.agentsProjectSummaryRefresh).toHaveLength(1);
        await act(async () => d.resolve({ ok: true }));
      });

      it("success: the page reads the fleet again (so the new text and 'Updated just now' arrive) and says so politely", async () => {
        await open({ tasks: read(withRefresh(), { reload }), needs: read(decision) }, { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: true }) });
        await click(btn("mantaui"));
        expect(reload).toHaveBeenCalled();
        expect(q('[role="status"].sr-only')?.textContent).toContain("Summary refreshed");
        expect(qa('[role="alert"]')).toHaveLength(0);
      });

      it("failure: the box's reason is shown under the project's heading — never a silent no-op — and the button is usable again", async () => {
        await open({ tasks: read(withRefresh(), { reload }), needs: read(decision) }, { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: false, error: "Couldn’t write a new summary. The model refused: OAuth access token has been revoked." }) });
        await click(btn("mantaui"));
        const alert = section("mantaui").querySelector<HTMLElement>('[data-testid="fleet-summary-refresh-error"]')!;
        expect(alert.getAttribute("role")).toBe("alert");
        expect(alert.textContent).toContain("OAuth access token has been revoked");
        expect(btn("mantaui")!.disabled).toBe(false);
        expect(section("ethernal").querySelector('[data-testid="fleet-summary-refresh-error"]')).toBeNull();
        // pressing again clears the old reason while it tries
        const d = deferred<{ ok: true }>();
        api.calls.agentsProjectSummaryRefresh.length = 0;
        void d;
      });

      it("failure by exception (box unreachable, a refusal sentence) is shown the same way", async () => {
        await open({ tasks: read(withRefresh(), { reload }), needs: read(decision) }, { agentsProjectSummaryRefresh: () => Promise.reject(new Error("HTTP 502")) });
        await click(btn("capo"));
        expect(section("capo").querySelector('[data-testid="fleet-summary-refresh-error"]')?.textContent).toContain("HTTP 502");
        expect(btn("capo")!.disabled).toBe(false);
      });

      it("a new press clears the previous reason", async () => {
        let n = 0;
        await open({ tasks: read(withRefresh(), { reload }), needs: read(decision) }, { agentsProjectSummaryRefresh: () => (++n === 1 ? Promise.resolve({ ok: false, error: "No model is available to write the summary just now." }) : Promise.resolve({ ok: true })) });
        await click(btn("mantaui"));
        expect(section("mantaui").querySelector('[data-testid="fleet-summary-refresh-error"]')).toBeTruthy();
        await click(btn("mantaui"));
        expect(section("mantaui").querySelector('[data-testid="fleet-summary-refresh-error"]')).toBeNull();
      });

      it("already being written (the box says so, or the stored state is 'writing'): the icon spins and is disabled until the read says it's done; no error", async () => {
        await open({ tasks: read(withRefresh({ projects: [proj("mantaui", "MantaUI", { summary: { ...stored, state: "writing" } }), proj("ethernal", "Ethernal")] }), { reload }), needs: read(decision) }, { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: true, alreadyWriting: true }) });
        const b = btn("mantaui")!;
        expect(b.disabled).toBe(true);
        expect(b.querySelector("svg")?.getAttribute("class")).toContain("motion-safe:animate-spin");
        expect(qa('[data-testid="fleet-summary-refresh-error"]')).toHaveLength(0);
        expect(btn("ethernal")!.disabled).toBe(false);
      });

      it("the box is unreachable: the button is disabled with the reason as its title (and nothing is sent)", async () => {
        resetStore({ usage: [], jobs: {}, jobSkew: {}, drafts: [], connectionState: { state: "disconnected" } } as never);
        await open({ tasks: read(withRefresh()), needs: read(decision) }, { agentsProjectSummaryRefresh: () => Promise.resolve({ ok: true }) });
        const b = btn("mantaui")!;
        expect(b.disabled).toBe(true);
        expect(b.title).toBe("Unavailable until the box is reachable");
      });
    });

    // ---- which summaries the owner saw (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5.4, AC-19, AC-21, AC-25): invisible, background ----
    describe("the summary-seen report", () => {
      type FakeEntry = { target: Element; isIntersecting: boolean; intersectionRatio: number };
      const observers: Array<{ cb: (entries: FakeEntry[]) => void; observed: Set<Element>; options?: IntersectionObserverInit }> = [];
      let visibility: "visible" | "hidden" = "visible";
      let focused = true;
      const realIO = globalThis.IntersectionObserver;

      beforeEach(() => {
        observers.length = 0;
        visibility = "visible";
        focused = true;
        class FakeIO {
          observed = new Set<Element>();
          constructor(public cb: (entries: FakeEntry[]) => void, public options?: IntersectionObserverInit) {
            observers.push(this);
          }
          observe(el: Element) {
            this.observed.add(el);
          }
          unobserve(el: Element) {
            this.observed.delete(el);
          }
          disconnect() {
            this.observed.clear();
          }
        }
        globalThis.IntersectionObserver = FakeIO as unknown as typeof IntersectionObserver;
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
        vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
      });
      afterEach(() => {
        globalThis.IntersectionObserver = realIO;
        delete (document as unknown as Record<string, unknown>).visibilityState;
        vi.useRealTimers();
      });

      const seenCalls = () => api.calls.agentsProjectSummarySeen ?? [];
      const summaryBlock = (slug: string) => section(slug).querySelector<HTMLElement>('[data-testid="fleet-summary"]')!;
      /** Tell the page how much of a block is in the viewport. */
      const intersect = (slug: string, ratio: number) => {
        const el = summaryBlock(slug);
        for (const o of observers) if (o.observed.has(el)) o.cb([{ target: el, isIntersecting: ratio > 0, intersectionRatio: ratio }]);
      };
      const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
      const seenApi = { agentsProjectSummarySeen: () => Promise.resolve({ ok: true as const, recorded: 1, ignored: 0 }) };

      it("observes only the blocks that show a stored summary, at half visibility, with the native IntersectionObserver", async () => {
        await open({ tasks: read(overview()), needs: read(decision) }, seenApi);
        const watched = observers.flatMap((o) => [...o.observed]);
        expect(watched.map((el) => el.closest<HTMLElement>('[data-testid="fleet-project"]')!.dataset.project).sort()).toEqual(["capo", "mantaui"]);
        expect(observers[0].options?.threshold).toBe(0.5);
      });

      it("AC-19: half of a stored summary in view for 2 s with the window up front → one report {slug, writtenAt, via: view}, batched; at 1.9 s nothing", async () => {
        await open({ tasks: read(overview()), needs: read(decision) }, seenApi);
        vi.useFakeTimers();
        intersect("mantaui", 0.6);
        await advance(1900);
        intersect("mantaui", 0.4); // scrolled away at 1.9 s: nothing, however long we wait
        await advance(30_000);
        expect(seenCalls()).toHaveLength(0);
        intersect("mantaui", 0.6);
        await advance(2000);
        expect(seenCalls()).toHaveLength(0); // queued: the batch goes out within 10 s
        await advance(10_000);
        expect(seenCalls()).toEqual([[{ seen: [{ slug: "mantaui", writtenAt: NOW - 12 * MIN, via: "view" }] }]]);
        expect(text()).not.toMatch(/seen/i); // nothing on screen changes
      });

      it("less than half in view, a hidden window, or a window without focus: no report", async () => {
        await open({ tasks: read(overview()), needs: read(decision) }, seenApi);
        vi.useFakeTimers();
        intersect("mantaui", 0.4);
        await advance(30_000);
        intersect("mantaui", 0.9);
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        await advance(30_000);
        visibility = "visible";
        focused = false;
        window.dispatchEvent(new Event("blur"));
        await advance(30_000);
        expect(seenCalls()).toHaveLength(0);
        focused = true;
        window.dispatchEvent(new Event("focus"));
        await advance(2000 + 10_000);
        expect(seenCalls()).toHaveLength(1);
      });

      it("a project whose summary has nothing stored is never reported", async () => {
        await open({ tasks: read(overview()), needs: read(decision) }, seenApi);
        vi.useFakeTimers();
        expect(section("ethernal").querySelector('[data-testid="fleet-summary"]')!.getAttribute("data-seen-slug")).toBeNull();
        await advance(30_000);
        expect(seenCalls()).toHaveLength(0);
      });

      it("AC-21: after a refresh, the new text displayed while the window is visible is reported at once as via: refresh", async () => {
        const withRefresh = overview({ summaryRefresh: true });
        const newer = overview({ summaryRefresh: true, projects: withRefresh.projects!.map((p) => (p.slug === "mantaui" ? { ...p, summary: { ...p.summary!, writtenAt: NOW - 1000 } } : p)) });
        const reloadNew = vi.fn(async () => {
          h!.rerender(<FleetPage tasks={read(newer, { reload: reloadNew })} needs={read(decision)} onOpenNeeds={onOpenNeeds} />);
        });
        await open({ tasks: read(withRefresh, { reload: reloadNew }), needs: read(decision) }, { ...seenApi, agentsProjectSummaryRefresh: () => Promise.resolve({ ok: true }) });
        vi.useFakeTimers();
        await act(async () => {
          section("mantaui").querySelector<HTMLButtonElement>('button[aria-label="Refresh summary"]')!.click();
        });
        await advance(0);
        await advance(10_000);
        expect(seenCalls()).toEqual([[{ seen: [{ slug: "mantaui", writtenAt: NOW - 1000, via: "refresh" }] }]]);
      });

      it("AC-25: a box with no such channel rejects the call once; reporting stops for the page session and nothing is shown", async () => {
        await open({ tasks: read(overview()), needs: read(decision) }, { agentsProjectSummarySeen: () => Promise.reject(new Error("unknown rpc channel: agents:project-summary-seen")) });
        vi.useFakeTimers();
        intersect("mantaui", 1);
        await advance(2000 + 10_000);
        expect(seenCalls()).toHaveLength(1);
        intersect("capo", 1);
        await advance(2000 + 10_000);
        expect(seenCalls()).toHaveLength(1);
        expect(qa('[role="alert"]')).toHaveLength(0);
      });

      it("review fix #3: a network failure on the call does not end reporting — the report is sent again with the next batch", async () => {
        let n = 0;
        await open({ tasks: read(overview()), needs: read(decision) }, { agentsProjectSummarySeen: () => (++n === 1 ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve({ ok: true as const, recorded: 1, ignored: 0 })) });
        vi.useFakeTimers();
        intersect("mantaui", 1);
        await advance(2000 + 10_000);
        expect(seenCalls()).toHaveLength(1);
        await advance(10_000);
        expect(seenCalls()).toHaveLength(2);
        expect(seenCalls()[1]).toEqual(seenCalls()[0]);
      });

      it("a client without the call (an older client) observes nothing and reports nothing", async () => {
        installMockApi({ agentsList: () => Promise.resolve(AGENTS) }, { absent: ["agentsProjectSummarySeen"] });
        h = mount(<FleetPage tasks={read(overview())} needs={read(decision)} onOpenNeeds={onOpenNeeds} />);
        await h.flush();
        await h.flush();
        expect(observers.flatMap((o) => [...o.observed])).toHaveLength(0);
      });
    });

    it("AC-32: keyboard order inside a project is heading → decision card → phrase → Open session", async () => {
      await open({ tasks: read(overview()), needs: read(decision) });
      const label = (e: Element) => (e.tagName === "H2" ? "h2" : (e.getAttribute("data-testid") === "fleet-decision" ? "decision" : e.getAttribute("aria-label")));
      expect([...section("capo").querySelectorAll("h2, button")].map(label)).toEqual(["h2", "decision"]);
      expect([...section("mantaui").querySelectorAll("h2, button")].map(label).slice(0, 3)).toEqual(["h2", "Details: Fix the crash on reopen", "Open session: Fix the crash on reopen"]);
    });
  });
});
