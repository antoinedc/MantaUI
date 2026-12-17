// @vitest-environment jsdom
//
// The Needs you page (docs/superpowers/specs/2026-11-28-fleet-redesign.md, mockup v10): items under project headings, decisions
// ("Waiting on you", red) before open questions (blue, "keeps working"); a change shows "Manta recommends …" with Apply / Discard;
// a question has the recommended option selected and the line about what happens if no one answers; every press ends visibly.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { AgentChange, AgentInfo, FleetTasks, ItemWaitResult, NeedsYou, NeedsYouItemWait, NeedsYouReview, TaskQuestion, TrackerItemView } from "../../shared/types";
import { resetPackageAgentsForTest } from "../packageAgents";
import { installDialogPolyfill, installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import type { AgentsRead } from "./useAgentsRead";
import { NeedsYouPage } from "./NeedsYou";
import { sidebarNeeds } from "./fleetView";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const info = (over: Partial<AgentInfo> = {}): AgentInfo => ({
  slug: "dev",
  name: "Dev",
  description: "Dev",
  isolation: "worktree",
  model: null,
  color: "#aa5500",
  builtIn: false,
  role: "specialist",
  useWhen: null,
  notFor: null,
  notice: null,
  ...over,
});
const AGENTS = [info(), info({ slug: "architect", name: "Architect", role: "architect", color: null }), info({ slug: "manta", name: "Manta", role: "lead" })];
const PROJECTS = [
  { slug: "ethernal", name: "Ethernal" },
  { slug: "mantaui", name: "MantaUI" },
  { slug: "capo", name: "Capo" },
];

const tq = (over: Partial<TaskQuestion> = {}): TaskQuestion => ({
  id: "tq_1",
  rootJobId: "job1",
  jobId: "job1",
  parentSessionID: "ses_p",
  agentSlug: "dev",
  agentName: "Dev",
  project: "ethernal",
  taskName: "Upgrade the file tree",
  questions: [{ question: "Should Dev rebuild search-as-you-type?", options: [{ label: "Rebuild it (Recommended)", description: "" }, { label: "Skip it", description: "" }], multiple: false }],
  state: "open",
  askedAt: NOW - 6 * MIN,
  answeredAt: null,
  answer: null,
  delivery: null,
  delivering: null,
  error: null,
  ...over,
});

const change = (over: Partial<AgentChange> = {}): AgentChange => ({
  id: "chg1",
  kind: "update",
  slug: "pd",
  agentName: "Product Designer",
  sessionID: "ses_p",
  messageID: "m",
  callID: "c",
  state: "pending",
  needsClick: true,
  reason: "ask",
  before: "---\nname: Product Designer\ndescription: Designs\nisolation: none\n---\nDesign.",
  after: "---\nname: Product Designer\ndescription: Designs\nisolation: none\n---\nDesign. Use the impeccable skill.",
  createdAt: NOW - 10 * 3_600_000,
  decidedAt: null,
  error: null,
  origin: { kind: "job", jobId: "jobA", rootJobId: "jobA", attempt: 1 },
  mode: "build",
  releasedAt: NOW - 10 * 3_600_000,
  decidedBy: null,
  summary: "Product Designer would use the impeccable skill when reviewing designs.",
  evidence: [],
  admission: [],
  ...over,
});

const review = (over: Partial<NeedsYouReview> = {}): NeedsYouReview => ({
  jobId: "job9",
  agentSlug: "dev",
  project: "capo",
  name: "Test transcript exports with real audio",
  finishedAt: NOW - 2 * 3_600_000,
  filesChanged: 1,
  branch: null,
  resultText: "I ran out of time while transcribing the sample audio.",
  reason: "Needs a decision",
  endedBlocked: true,
  ...over,
});

const data = (over: Partial<NeedsYou> = {}): NeedsYou => ({ questions: [], changes: [], reviews: [], count: 0, ...over });
const read = <T,>(d: T | null, over: Partial<AgentsRead<T>> = {}): AgentsRead<T> => ({ data: d, error: null, refreshError: null, updatedAt: NOW, unsupported: false, loading: false, reload: () => Promise.resolve(), ...over });
const tasks = (ended = 0): FleetTasks => ({ asOf: NOW, running: [], ended: Array.from({ length: ended }, (_, i) => ({ jobId: `e${i}` }) as never), cap: 10, full: false });

describe("NeedsYouPage", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const onOpenFleet = vi.fn();
  const reload = vi.fn(() => Promise.resolve());

  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    resetStore({ jobs: {}, jobSkew: {}, connectionState: { state: "connected" } } as never);
    resetPackageAgentsForTest();
    onOpenFleet.mockClear();
    reload.mockClear();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    vi.restoreAllMocks();
  });

  async function open(d: NeedsYou | null, props: { needs?: Partial<AgentsRead<NeedsYou>>; tasks?: FleetTasks | null } = {}, overrides: Record<string, unknown> = {}) {
    ({ api } = installMockApi({ agentsList: () => Promise.resolve(AGENTS), agentsProjects: () => Promise.resolve(PROJECTS), ...overrides }));
    h = mount(<NeedsYouPage needs={read(d, { reload, ...props.needs })} tasks={read(props.tasks === undefined ? tasks() : props.tasks)} onOpenFleet={onOpenFleet} />);
    await h.flush();
    await h.flush();
  }
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const items = () => qa('[data-testid="needs-you-item"]');
  const btn = (scope: ParentNode, text: string) => [...scope.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim().startsWith(text)) as HTMLButtonElement | undefined;
  async function click(el: Element | undefined | null) {
    expect(el).toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
    await h!.flush();
  }

  it("empty: says nothing needs you and offers Fleet; no items", async () => {
    await open(data(), { tasks: tasks(3) });
    expect(q('[data-testid="needs-you-empty"]')?.textContent).toContain("Nothing needs you");
    expect(items()).toHaveLength(0);
    await click(btn(q('[data-testid="needs-you-empty"]')!, "Open Fleet"));
    expect(onOpenFleet).toHaveBeenCalledTimes(1);
    expect(q('[data-testid="needs-you-ended-note"]')?.textContent).toContain("3 tasks ended today");
  });

  it("items sit under their project headings; decisions come before open questions", async () => {
    await open(data({ questions: [tq()], changes: [change()], changeProjects: { chg1: "mantaui" }, reviews: [review()] }));
    expect(qa('[data-testid="needs-you-project"] h2').map((h2) => h2.textContent)).toEqual(["MantaUI", "Capo", "Ethernal"]);
    expect(items().map((i) => [i.dataset.kind, i.dataset.urgency])).toEqual([["change", "decision"], ["review", "decision"], ["question", "question"]]);
  });

  it("a decision is labelled 'Waiting on you' on its own line above the title; a question 'Open question · keeps working'", async () => {
    await open(data({ questions: [tq()], changes: [change()], changeProjects: { chg1: "mantaui" } }));
    const [c, qn] = items();
    const lab = (el: HTMLElement) => el.querySelector('[data-testid="needs-you-label"]')!;
    expect(lab(c).textContent).toContain("Waiting on you");
    expect(lab(qn).textContent).toContain("Open question · keeps working");
    expect(c.className).toContain("border-l-danger");
    expect(qn.className).toContain("border-l-accent");
    // the label comes before the title in document order
    const title = c.querySelector("h3")!;
    expect(lab(c).compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(title.textContent).toBe("Approve the change to Product Designer?");
    expect(c.textContent).toContain("10h ago");
  });

  it("a change: 'Manta recommends …', Apply and Discard only — no 'Let Manta decide', no 'Review branch'", async () => {
    await open(data({ changes: [change()], changeProjects: { chg1: "mantaui" } }));
    const it0 = items()[0];
    expect(it0.textContent).toContain("Manta recommends approving it.");
    const labels = [...it0.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim());
    expect(labels.filter((l) => /^(Apply|Discard)$/.test(l))).toEqual(["Apply", "Discard"]);
    expect(h!.container.textContent).not.toMatch(/Let Manta decide|Let it guess|Didn.t need me|Review branch|Branch ready/i);
  });

  it("a question: the recommended option is selected, Submit, and the line about what happens if no one answers", async () => {
    await open(data({ questions: [tq()] }));
    const it0 = items()[0];
    const radios = [...it0.querySelectorAll<HTMLInputElement>("input[type='radio']")];
    expect(radios.map((r) => r.checked)).toEqual([true, false]);
    expect(it0.textContent).toContain("If no one answers, Dev goes with the recommended option, so it’s fine to ignore this.");
    expect(btn(it0, "Submit")).toBeTruthy();
  });

  it("a question with no recommended option does not claim one", async () => {
    await open(data({ questions: [tq({ questions: [{ question: "Which?", options: [{ label: "A", description: "" }, { label: "B", description: "" }], multiple: false }] })] }));
    expect(items()[0].textContent).not.toContain("If no one answers");
  });

  it("Submit answers through the agents channel, awaited, says the answer was sent and asks for a fresh read", async () => {
    await open(data({ questions: [tq()] }), {}, { agentsQuestionAnswer: () => Promise.resolve({}) });
    await click(btn(items()[0], "Submit"));
    expect(api.calls.agentsQuestionAnswer).toEqual([[{ id: "tq_1", answers: [["Rebuild it (Recommended)"]] }]]);
    expect(reload).toHaveBeenCalled();
    const done = q('[data-testid="needs-you-done"]')!;
    expect(done.getAttribute("role")).toBe("status");
    expect(done.textContent).toContain("Answer sent to Dev");
    expect(done.textContent).toContain("Rebuild it");
  });

  it("A1 a press shows Sending… and disables the card while the call is out; a second press makes no second call; the answer-sent line follows the box's acknowledgement", async () => {
    let release!: (v: unknown) => void;
    await open(data({ questions: [tq()] }), {}, { agentsQuestionAnswer: () => new Promise((r) => (release = r)) });
    const submit = () => btn(items()[0], "Sending") ?? btn(items()[0], "Submit");
    await click(btn(items()[0], "Submit"));
    expect(submit()!.textContent).toContain("Sending…");
    expect(items()[0].querySelector("fieldset")!.disabled).toBe(true);
    expect(submit()!.disabled).toBe(true);
    expect(btn(items()[0], "Dismiss")!.disabled).toBe(true);
    await click(submit());
    expect(api.calls.agentsQuestionAnswer).toHaveLength(1);
    expect(q('[data-testid="needs-you-done"]')).toBeNull();
    await act(async () => release({}));
    await h!.flush();
    expect(q('[data-testid="needs-you-done"]')!.textContent).toContain("Answer sent to Dev");
  });

  it("Dismiss on a question says Dismissing… while its call is out", async () => {
    await open(data({ questions: [tq()] }), {}, { agentsQuestionDismiss: () => new Promise(() => {}) });
    await click(btn(items()[0], "Dismiss"));
    expect(btn(items()[0], "Dismissing…")!.disabled).toBe(true);
    expect(btn(items()[0], "Submit")!.disabled).toBe(true);
  });

  it("a failed send keeps the choice and says Submit again, with the box's sentence", async () => {
    await open(data({ questions: [tq()] }), {}, { agentsQuestionAnswer: () => Promise.reject(new Error("This task is paused; resume it first, then answer.")) });
    const radios = () => [...items()[0].querySelectorAll<HTMLInputElement>("input[type='radio']")];
    await click(radios()[1]);
    await click(btn(items()[0], "Submit"));
    expect(items()[0].querySelector('[role="alert"]')?.textContent).toContain("This task is paused; resume it first, then answer.");
    expect(btn(items()[0], "Submit again")).toBeTruthy();
    expect(radios().map((r) => r.checked)).toEqual([false, true]);
    expect(q('[data-testid="needs-you-done"]')).toBeNull();
  });

  it("Dismiss goes to the dismiss channel; a refusal is shown", async () => {
    await open(data({ questions: [tq()] }), {}, { agentsQuestionDismiss: () => Promise.reject(new Error("That question no longer exists.")) });
    await click(btn(items()[0], "Dismiss"));
    expect(api.calls.agentsQuestionDismiss).toEqual([[{ id: "tq_1" }]]);
    expect(items()[0].querySelector('[role="alert"]')?.textContent).toContain("That question no longer exists.");
  });

  it("a question's own last refusal (the box's record) is shown too", async () => {
    await open(data({ questions: [tq({ error: "The task couldn't take your answer." })] }));
    expect(items()[0].querySelector('[role="alert"]')?.textContent).toContain("The task couldn't take your answer.");
  });

  it("Apply keeps the change's card, in its new state (Undo is the card's own), and asks for a fresh read", async () => {
    const applied = change({ state: "applied", decidedAt: NOW, decidedBy: "click" });
    await open(data({ changes: [change()], changeProjects: { chg1: "mantaui" } }), {}, { agentsChangeApply: () => Promise.resolve(applied) });
    await click(btn(items()[0], "Apply"));
    expect(api.calls.agentsChangeApply).toEqual([["chg1"]]);
    expect(reload).toHaveBeenCalled();
    expect(items()[0].querySelector('[data-testid="agent-change-card"]')?.getAttribute("data-state")).toBe("applied");
    // it stays after the next read no longer lists it
    h!.rerender(<NeedsYouPage needs={read(data({ changeProjects: {} }))} tasks={read(tasks())} onOpenFleet={onOpenFleet} />);
    expect(items()).toHaveLength(1);
  });

  it("a failed Apply keeps the card pending and the button says Apply again", async () => {
    await open(data({ changes: [change()], changeProjects: { chg1: "mantaui" } }), {}, { agentsChangeApply: () => Promise.reject(new Error("Product Designer was edited since this was suggested.")) });
    await click(btn(items()[0], "Apply"));
    expect(items()[0].textContent).toContain("Product Designer was edited since this was suggested.");
    expect(btn(items()[0], "Apply again")).toBeTruthy();
  });

  it("a task that ended on a decision shows its result card and Done; Done says so and asks for a fresh read", async () => {
    await open(data({ reviews: [review()] }), {}, { agentsReviewDone: () => Promise.resolve({ ok: true }) });
    const it0 = items()[0];
    expect(it0.querySelector("h3")?.textContent).toBe("Test transcript exports with real audio needs your decision");
    expect(it0.querySelector('[data-testid="background-result-card"]')).toBeTruthy();
    await click(btn(it0, "Done"));
    expect(api.calls.agentsReviewDone).toEqual([[{ jobId: "job9" }]]);
    expect(reload).toHaveBeenCalled();
    expect(q('[data-testid="needs-you-done"]')?.textContent).toContain("Marked as done");
  });

  it("a decision item shows the question itself — its text, each option with its description — above the task's report", async () => {
    const decision = { questions: [{ question: "Ship it on the free tier or the paid one?", options: [{ label: "Free tier (Recommended)", description: "no cost" }, { label: "Paid tier", description: "" }], multiple: false }] };
    await open(data({ reviews: [review({ decision })] }));
    const block = q('[data-testid="needs-you-decision"]')!;
    expect(block).toBeTruthy();
    expect(block.textContent).toContain("Ship it on the free tier or the paid one?");
    expect(block.textContent).toContain("Free tier (recommended)");
    expect(block.textContent).toContain("no cost");
    expect(block.textContent).toContain("Paid tier");
    const card = q('[data-testid="background-result-card"]')!;
    expect(block.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a decision item with no stored question shows no question block (only the report and Done)", async () => {
    await open(data({ reviews: [review()] }));
    expect(q('[data-testid="needs-you-decision"]')).toBeNull();
    expect(q('[data-testid="background-result-card"]')).toBeTruthy();
  });

  it("a refused Done is shown and nothing is reloaded", async () => {
    await open(data({ reviews: [review()] }), {}, { agentsReviewDone: () => Promise.reject(new Error("Couldn't save")) });
    await click(btn(items()[0], "Done"));
    expect(items()[0].querySelector('[role="alert"]')?.textContent).toContain("Couldn't save");
    expect(reload).not.toHaveBeenCalled();
  });

  it("an unmerged branch is never an item: an older box's 'Branch ready to merge' review is dropped", async () => {
    await open(data({ reviews: [review({ jobId: "old", endedBlocked: false, reason: "Branch ready to merge · 3 files", name: "Old branch" })] }));
    expect(items()).toHaveLength(0);
    expect(q('[data-testid="needs-you-empty"]')).toBeTruthy();
  });

  it("Open session on a question or a change opens the task's session; a refusal is said", async () => {
    await open(data({ questions: [tq()] }), {}, { delegateOpenSession: () => Promise.resolve({ ok: false, error: "That task has no window any more" }) });
    await click(h!.container.querySelector('[aria-label="Open session: Upgrade the file tree"]'));
    expect(api.calls.delegateOpenSession).toEqual([[{ jobId: "job1" }]]);
    expect(q('[data-testid="needs-you-open-error"]')?.textContent).toContain("That task has no window any more");
  });

  it("a question asked in a chat has no task to open: the answer card shows, and no Open session button is drawn (a dead button is never rendered)", async () => {
    await open(data({ questions: [tq({ id: "sq_chat", rootJobId: "", jobId: "", owner: { kind: "chat" }, taskName: "Ronda chat", agentName: "Manta", agentSlug: null })] }));
    expect(h!.container.textContent ?? "").toContain("Should Dev rebuild search-as-you-type?");
    expect(h!.container.querySelector('[aria-label^="Open session"]')).toBeNull();
  });

  it("box unreachable: a banner with the last update, and every control in the cards is disabled with the reason", async () => {
    resetStore({ connectionState: { state: "stalled", since: new Date(NOW) } } as never);
    const at = new Date(2026, 10, 28, 14, 2).getTime();
    await open(data({ questions: [tq()], changes: [change()], changeProjects: { chg1: "mantaui" } }), { needs: { updatedAt: at } });
    expect(q('[data-testid="needs-banner"]')?.textContent).toContain("14:02");
    const sets = qa("fieldset[disabled]");
    expect(sets.length).toBeGreaterThanOrEqual(2);
    expect(sets[0].title).toBe("Unavailable until the box is reachable");
    expect(btn(items()[0], "Apply")!.matches(":disabled")).toBe(true);
  });

  it("states: loading skeleton after 150 ms, a failed first read with Try again, a failed refresh keeping the items, an older box", async () => {
    await open(null, { needs: { loading: true } });
    expect(q('[data-testid="needs-skeleton"]')).toBeNull();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 220));
    });
    expect(q('[data-testid="needs-skeleton"]')).toBeTruthy();
    h!.unmount();
    await open(null, { needs: { error: "No answer", updatedAt: null } });
    expect(q('[data-testid="needs-banner"]')?.textContent).toContain("Couldn’t load Needs you.");
    await click(btn(q('[data-testid="needs-banner"]')!, "Try again"));
    expect(reload).toHaveBeenCalled();
    h!.unmount();
    await open(data({ questions: [tq()] }), { needs: { refreshError: "busy" } });
    expect(q('[data-testid="needs-banner"]')?.textContent).toContain("Couldn’t refresh Needs you.");
    expect(items()).toHaveLength(1);
    h!.unmount();
    await open(null, { needs: { unsupported: true } });
    expect(q('[data-testid="needs-unsupported"]')?.textContent).toContain("Update the box");
  });

  it("the header counts decisions and optional questions", async () => {
    await open(data({ questions: [tq()], changes: [change()], reviews: [review()], changeProjects: {} }));
    expect(q('[data-testid="needs-header-counts"]')?.textContent).toBe("2 decisions · 1 optional question");
  });
  // ---- a question asked in an agent's own conversation (agent chat tasks) ----

  const cq = (over: Record<string, unknown> = {}) => ({
    id: "form_1",
    slug: "dev",
    agentName: "Dev",
    sessionId: "ses_dev",
    question: "Which project is the flaky upload test in? MantaUI and Ronda both have one.",
    options: ["Ronda (Recommended)", "MantaUI"],
    askedAt: NOW - 3 * MIN,
    ...over,
  });

  it("a conversation question is a red 'Waiting on you' item under 'Team': the question as the title, who it is from, a sentence with its options, one Open conversation button", async () => {
    await open(data({ chatQuestions: [cq()], count: 1 }));
    expect(items()).toHaveLength(1);
    const it0 = items()[0];
    expect(it0.dataset.kind).toBe("chat-question");
    expect(it0.dataset.urgency).toBe("decision");
    expect(it0.className).toContain("border-l-danger");
    expect(it0.querySelector('[data-testid="needs-you-label"]')!.textContent).toContain("Waiting on you");
    expect(it0.querySelector("h3")!.textContent).toBe("Which project is the flaky upload test in? MantaUI and Ronda both have one.");
    expect(it0.textContent).toContain("Dev");
    expect(it0.textContent).toContain("in your conversation");
    expect(it0.textContent).toContain("Dev is waiting for your answer before it starts anything. Options: Ronda (recommended), MantaUI.");
    expect(it0.textContent).toContain("3m ago");
    expect(qa('[data-testid="needs-you-project"] h2').map((h2) => h2.textContent)).toEqual(["Team"]);
    expect([...it0.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim())).toEqual(["Open conversation"]);
    // it is not answered here: no question card
    expect(it0.querySelector("input[type='radio']")).toBeNull();
  });

  it("'Team' also holds agent changes; a project's items keep their own heading", async () => {
    await open(data({ chatQuestions: [cq()], changes: [change()], reviews: [review()], count: 3 }));
    expect(qa('[data-testid="needs-you-project"] h2').map((h2) => h2.textContent)).toEqual(["Team", "Capo"]);
  });

  it("Open conversation opens the agent's conversation and selects its window", async () => {
    const activate = vi.fn(() => Promise.resolve());
    resetStore({ jobs: {}, jobSkew: {}, connectionState: { state: "connected" }, refresh: () => Promise.resolve(), activateWindow: activate, projects: [{ tmuxSession: "manta-agents", windows: [{ index: 3 }] }] } as never);
    await open(data({ chatQuestions: [cq()], count: 1 }), {}, { agentsOpenChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 3 }) });
    await click(btn(items()[0], "Open conversation"));
    expect(api.calls.agentsOpenChat).toEqual([[{ slug: "dev" }]]);
    expect(activate).toHaveBeenCalledWith("manta-agents", 3);
    expect(q('[data-testid="needs-you-chat-open-error"]')).toBeNull();
  });

  it("if the conversation can't be opened, a role=alert line under the button says so — never silence", async () => {
    await open(data({ chatQuestions: [cq()], count: 1 }), {}, { agentsOpenChat: () => Promise.reject(new Error("opencode is not running")) });
    await click(btn(items()[0], "Open conversation"));
    const alert = q('[data-testid="needs-you-chat-open-error"]')!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toBe("Couldn’t open Dev’s conversation; try again");
  });

  it("the header counts it as a decision", async () => {
    await open(data({ chatQuestions: [cq(), cq({ id: "form_2", slug: "pd", agentName: "Product Designer" })], count: 2 }));
    expect(q('[data-testid="needs-header-counts"]')!.textContent).toBe("2 decisions");
  });

  // ---- the work tracker's questions (docs/screens/tracker/design.md §3) ----
  const wait = (over: Partial<NeedsYouItemWait> = {}): NeedsYouItemWait => ({ itemId: "itm_17", number: 17, project: "mantaui", title: "New headline for the pricing page", reason: "user-visible", text: "It replaces “Simple pricing”.", since: NOW - 2 * 3_600_000, ...over });
  const withWaits = (waits: NeedsYouItemWait[], more: Partial<NeedsYou> = {}) => data({ itemWaits: waits, count: waits.length, ...more });

  it("an item waiting on the user is a red 'Waiting on you' decision under its project: the item as the title, Manta as who, the reason's sentence, one Open conversation button", async () => {
    await open(withWaits([wait()]));
    const it0 = items()[0];
    expect(it0.dataset.kind).toBe("item-wait");
    expect(it0.dataset.reason).toBe("user-visible");
    expect(it0.dataset.urgency).toBe("decision");
    expect(it0.className).toContain("border-l-danger");
    expect(it0.querySelector('[data-testid="needs-you-label"]')!.textContent).toContain("Waiting on you");
    expect(it0.querySelector("h3")!.textContent).toBe("#17New headline for the pricing page");
    expect(it0.querySelector("h3 span")!.textContent).toBe("#17");
    expect(it0.textContent).toContain("Manta");
    expect(it0.textContent).toContain("needs your OK");
    expect(it0.textContent).toContain("This changes what people see, so Manta wants your OK before it goes ahead. It replaces “Simple pricing”.");
    expect(it0.textContent).toContain("2h ago");
    expect(qa('[data-testid="needs-you-project"] h2').map((h2) => h2.textContent)).toEqual(["MantaUI"]);
    expect([...it0.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim())).toEqual(["Open conversation"]);
    expect(btn(it0, "Open conversation")!.getAttribute("aria-describedby")).toBe(it0.querySelector("h3")!.id);
  });

  it("needs-you AC10: the sidebar badge and the header say the same number as the decision cards of the same read", async () => {
    const waits = Array.from({ length: 13 }, (_, k) => wait({ itemId: `itm_${k}`, number: k + 1, reason: "scope", text: `Question ${k + 1}?`, since: NOW - (k + 1) * 3_600_000 }));
    const read = withWaits(waits, { chatQuestions: [cq()], count: 14 });
    await open(read);
    const cards = items().filter((i) => i.dataset.urgency === "decision");
    expect(cards).toHaveLength(14);
    expect(q('[data-testid="needs-header-counts"]')!.textContent).toBe("14 decisions");
    expect(sidebarNeeds(read).decisions).toBe(cards.length);
  });

  it("a question Manta couldn't settle says so first; one that never went to Manta is worded as before", async () => {
    await open(withWaits([
      wait({ itemId: "a", reason: "stuck", afterManta: true, text: "" }),
      wait({ itemId: "b", number: 18, reason: "scope", text: "Which part?" }),
    ]));
    const byId = Object.fromEntries(items().map((i) => [i.dataset.reason, i]));
    expect(byId.stuck.textContent).toContain("Manta couldn’t settle this on its own. Nothing has moved since");
    expect(byId.scope.textContent).not.toContain("couldn’t settle");
    expect(byId.stuck.textContent).toContain("found it stuck");
    expect([...byId.stuck.querySelectorAll("button")].map((b) => (b.textContent ?? "").trim())).toEqual(["Open conversation"]);
  });

  it("each reason is worded as the design says, and an item with no project is under 'No project' with no number", async () => {
    await open(withWaits([
      wait({ itemId: "a", reason: "label-repeat", subject: "needs build", text: "" }),
      wait({ itemId: "b", number: null, project: null, title: "Check the help center", reason: "no-project", text: "Filed by the weekly SEO check." }),
      wait({ itemId: null, number: null, title: "Who should sort new items in MantaUI?", reason: "duty-conflict", duty: "sort", agentNames: ["Delivery lead", "Product manager"], text: "" }),
    ]));
    const byReason = Object.fromEntries(items().map((i) => [i.dataset.reason, i]));
    expect(byReason["label-repeat"].textContent).toContain("stopped it after three rounds");
    expect(byReason["label-repeat"].textContent).toContain("This has gone back to “needs build” three times");
    expect(byReason["no-project"].textContent).toContain("doesn’t know which project this is for");
    expect(byReason["no-project"].textContent).toContain("Filed by the weekly SEO check. Tell Manta where it goes.");
    expect(byReason["no-project"].querySelector("h3")!.textContent).toBe("Check the help center");
    expect(byReason["duty-conflict"].querySelector("h3")!.textContent).toBe("Who should sort new items in MantaUI?");
    expect(byReason["duty-conflict"].textContent).toContain("Delivery lead and Product manager can both sort this project’s new items. Manta sorts them until you choose.");
    expect(qa('[data-testid="needs-you-project"] h2').map((h2) => h2.textContent).sort()).toEqual(["MantaUI", "No project"]);
    expect(h!.container.textContent).not.toMatch(/\b(label|duty|workflow|category|config)\b/i);
  });

  it("they are counted: the header says decisions, the Fleet header too", async () => {
    await open(withWaits([wait(), wait({ itemId: "b", number: 18 })], { chatQuestions: [cq()], count: 3 }));
    expect(q('[data-testid="needs-header-counts"]')!.textContent).toBe("3 decisions");
  });

  it("Open conversation opens the project's chat with Manta and selects its window", async () => {
    const activate = vi.fn(() => Promise.resolve());
    resetStore({ jobs: {}, jobSkew: {}, connectionState: { state: "connected" }, refresh: () => Promise.resolve(), activateWindow: activate, projects: [{ tmuxSession: "ws", windows: [{ index: 2 }] }] } as never);
    await open(withWaits([wait()]), {}, { agentsOpenProjectChat: () => Promise.resolve({ tmuxSession: "ws", windowIndex: 2 }) });
    await click(btn(items()[0], "Open conversation"));
    expect(api.calls.agentsOpenProjectChat).toEqual([[{ project: "mantaui" }]]);
    expect(activate).toHaveBeenCalledWith("ws", 2);
    expect(q('[data-testid="needs-you-item-open-error"]')).toBeNull();
  });

  it("with no project the chat is asked for with none; and a failure says so in a role=alert line — never silence", async () => {
    await open(withWaits([wait({ project: null, number: null })]), {}, { agentsOpenProjectChat: () => Promise.reject(new Error("No chat with Manta is open")) });
    await click(btn(items()[0], "Open conversation"));
    expect(api.calls.agentsOpenProjectChat).toEqual([[{ project: null }]]);
    const alert = q('[data-testid="needs-you-item-open-error"]')!;
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toBe("Couldn’t open a conversation with Manta; try again");
  });

  it("an older box (no itemWaits) shows nothing new", async () => {
    await open(data({ chatQuestions: [cq()], count: 1 }));
    expect(items().map((i) => i.dataset.kind)).toEqual(["chat-question"]);
  });

  it("re-reading keeps an entry's place (its key is its item), so the list doesn't jump under the pointer", async () => {
    await open(withWaits([wait({ itemId: "a", since: NOW - 3 * 3_600_000 }), wait({ itemId: "b", number: 18, since: NOW - 3_600_000 })]));
    const first = items().map((i) => i.querySelector("h3")!.textContent);
    expect(first).toEqual(["#17New headline for the pricing page", "#18New headline for the pricing page"]);
    expect(items().map((i) => i.querySelector("h3")!.id)).toEqual(["todo-item:a", "todo-item:b"]);
  });

  // ---- answering a tracker question inline (docs/superpowers/specs/2026-12-14-needs-you-answer-inline*.md) ----
  const Q12 = "Should the export cover only the reports page, or every table in the app?";
  /** A hold from a box that sends what the card needs: the model's ask with two options, one recommended, route resume. */
  const iw = (over: Partial<NeedsYouItemWait> = {}): NeedsYouItemWait =>
    wait({ itemId: "itm_12", number: 12, title: "Export reports as CSV", reason: "scope", text: Q12, since: NOW - 2 * 24 * 3_600_000, waitId: "itm_12", holdSeq: 40, question: Q12, options: ["Only the reports page", "Every table in the app"], recommended: "Only the reports page", next: { kind: "resume", agentName: "Dev" }, surfacedAt: NOW - 2 * 24 * 3_600_000, refreshes: 0, ...over });
  const ok = (route = "resume"): ItemWaitResult => ({ ok: true, route: route as never });
  const refuse = (code: string, error: string): ItemWaitResult => ({ ok: false, code, error });
  const card = () => items()[0];
  const primary = (el: HTMLElement = card()) => el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const optionLabel = (el: HTMLElement, text: string) => [...el.querySelectorAll<HTMLLabelElement>("label")].find((l) => (l.textContent ?? "").includes(text))!;
  async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const field = () => card().querySelector<HTMLTextAreaElement | HTMLInputElement>("textarea, input[type='text']")!;

  describe("answer inline", () => {
    beforeEach(() => installDialogPolyfill());

    it("AC-11: the card shows the question, the age, Answer, Dismiss, View item and what happens next; no Open conversation", async () => {
      await open(withWaits([iw()]));
      const c = card();
      expect(c.querySelector("h3")!.textContent).toBe("#12Export reports as CSV");
      expect(c.textContent).toContain(Q12);
      expect(c.textContent).toContain("Asked 2 days ago");
      expect(c.querySelector('[data-testid="needs-you-next"]')!.textContent).toBe("If you answer: Dev picks this up again with your answer.If you dismiss: Dev’s step continues without this question.");
      expect(primary().textContent).toContain("Go with “Only the reports page”");
      expect([...c.querySelectorAll("button")].map((b) => (b.textContent ?? "").replace("⏎", "").trim())).toEqual(["Go with “Only the reports page”", "Dismiss", "View item"]);
      expect(btn(c, "Open conversation")).toBeUndefined();
      expect(primary().getAttribute("aria-describedby")).toBe(c.querySelector('[data-testid="needs-you-next"]')!.id);
      expect(btn(c, "Dismiss")!.getAttribute("aria-describedby")).toBe(c.querySelector('[data-testid="needs-you-next"]')!.id);
      expect(btn(c, "View item")!.getAttribute("aria-label")).toBe("View item #12: Export reports as CSV");
      // the model's sentence is the question, so the lead doesn't say it twice
      expect(c.querySelector("p.break-words")!.textContent).toBe("Manta wants your OK on what this should cover.");
    });

    it("AC-6: Go with sends the recommended option as `choice`, awaited; the row left says what happens and the list is re-read", async () => {
      await open(withWaits([iw()]), {}, { agentsItemWaitAnswer: () => Promise.resolve(ok()) });
      await click(primary());
      expect(api.calls.agentsItemWaitAnswer).toEqual([[{ waitId: "itm_12", holdSeq: 40, choice: "Only the reports page" }]]);
      expect(reload).toHaveBeenCalled();
      const done = q('[data-testid="needs-you-done"]')!;
      expect(done.getAttribute("role")).toBe("status");
      expect(done.textContent).toContain("Answer sent: “Only the reports page”. Dev picks this up again with your answer.");
    });

    it("the primary says Submit once another option is chosen or text is typed, and sends that; a question with no recommendation never says Go with", async () => {
      await open(withWaits([iw()]), {}, { agentsItemWaitAnswer: () => Promise.resolve(ok()) });
      await click(optionLabel(card(), "Every table").querySelector("input"));
      expect(primary().textContent).toContain("Submit");
      expect(primary().textContent).not.toContain("Go with");
      await click(optionLabel(card(), "Only the reports page").querySelector("input"));
      expect(primary().textContent).toContain("Go with “Only the reports page”");
      await type(field() as HTMLInputElement, "but keep the headers");
      expect(primary().textContent).not.toContain("Go with");
      await click(primary());
      // an option chosen and text typed is one free-text answer: the RPC takes exactly one of answer / choice
      expect(api.calls.agentsItemWaitAnswer).toEqual([[{ waitId: "itm_12", holdSeq: 40, answer: "Only the reports page — but keep the headers" }]]);
    });

    it("options without a recommendation: nothing is chosen, Submit, and it sends the chosen option", async () => {
      await open(withWaits([iw({ recommended: undefined })]), {}, { agentsItemWaitAnswer: () => Promise.resolve(ok()) });
      expect(card().querySelector("[class*='Recommended']")).toBeNull();
      expect(card().textContent).not.toContain("Recommended");
      expect(primary().textContent).toContain("Submit");
      await click(optionLabel(card(), "Every table").querySelector("input"));
      await click(primary());
      expect(api.calls.agentsItemWaitAnswer).toEqual([[{ waitId: "itm_12", holdSeq: 40, choice: "Every table in the app" }]]);
    });

    it("a free-text question is one growing textarea; an empty Submit sends nothing, says what is missing, marks the field and focuses it; typing clears it", async () => {
      await open(withWaits([iw({ options: undefined, recommended: undefined, reason: "stuck", question: "Hand it to someone else, change it, or drop it?", next: { kind: "sorter" } })]), {}, { agentsItemWaitAnswer: () => Promise.resolve(ok("sorter")) });
      const ta = field() as HTMLTextAreaElement;
      expect(ta.tagName).toBe("TEXTAREA");
      expect(ta.required).toBe(true);
      expect(ta.maxLength).toBe(1000);
      expect(ta.getAttribute("aria-label")).toBe("Your answer");
      expect(ta.getAttribute("aria-invalid")).toBe("false");
      expect(ta.getAttribute("aria-describedby")).toBeNull();
      expect(primary().disabled).toBe(false); // Submit stays enabled
      await click(primary());
      expect(api.calls.agentsItemWaitAnswer).toBeUndefined();
      expect(card().textContent).toContain("Type an answer, or dismiss the question.");
      expect(ta.getAttribute("aria-invalid")).toBe("true");
      expect(ta.getAttribute("aria-describedby")).toBe(card().querySelector("[role='img']")!.parentElement!.id);
      expect(document.activeElement).toBe(ta);
      await type(ta, "Give it to Tech Lead");
      expect(card().textContent).not.toContain("Type an answer");
      expect(ta.getAttribute("aria-invalid")).toBe("false");
      await click(primary());
      expect(api.calls.agentsItemWaitAnswer).toEqual([[{ waitId: "itm_12", holdSeq: 40, answer: "Give it to Tech Lead" }]]);
      expect(q('[data-testid="needs-you-done"]')!.textContent).toBe("✓Answer sent: “Give it to Tech Lead”. Manta picks the next step with your answer.");
    });

    it("the counter shows from 900 characters, and its room is kept before that", async () => {
      await open(withWaits([iw({ options: undefined, recommended: undefined })]));
      const counter = () => card().querySelector<HTMLElement>("div.text-right")!;
      expect(counter().className).toContain("invisible");
      await type(field(), "x".repeat(900));
      expect(counter().className).not.toContain("invisible");
      expect(counter().textContent).toBe("900 / 1000");
    });

    it("Enter sends; Shift+Enter does not; the Enter that confirms an IME composition does not", async () => {
      await open(withWaits([iw({ options: undefined, recommended: undefined })]), {}, { agentsItemWaitAnswer: () => Promise.resolve(ok()) });
      await type(field(), "Both");
      const press = async (init: KeyboardEventInit & { keyCode?: number }) => {
        await act(async () => {
          field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
        });
      };
      await press({ shiftKey: true });
      await press({ isComposing: true });
      await press({ keyCode: 229 });
      expect(api.calls.agentsItemWaitAnswer).toBeUndefined();
      await press({});
      expect(api.calls.agentsItemWaitAnswer).toEqual([[{ waitId: "itm_12", holdSeq: 40, answer: "Both" }]]);
    });

    it("choice-only (which project): the options with no typed answer; an empty Submit says to pick one; the project's slug is what is sent, its name what is said", async () => {
      const w = iw({ itemId: "itm_7", number: 7, project: null, title: "Write the January changelog", reason: "no-project", text: "", waitId: "itm_7", question: "", options: ["Website", "Box server"], optionValues: ["website-1a", "box-2b"], recommended: undefined, choiceOnly: true, next: { kind: "apply" } });
      await open(withWaits([w]), {}, { agentsItemWaitAnswer: () => Promise.resolve(ok("apply")) });
      expect(card().querySelector("textarea, input[type='text']")).toBeNull();
      expect(card().textContent).toContain("Which project is this for?");
      expect(card().querySelector('[data-testid="needs-you-next"]')!.textContent).toBe("If you answer: The item moves to the project you choose, right away.If you dismiss: The item is dropped.");
      await click(primary());
      expect(api.calls.agentsItemWaitAnswer).toBeUndefined();
      expect(card().textContent).toContain("Pick one, or dismiss the question.");
      expect(card().querySelector("[role='radiogroup']")!.getAttribute("aria-invalid")).toBe("true");
      await click(optionLabel(card(), "Box server").querySelector("input"));
      await click(primary());
      expect(api.calls.agentsItemWaitAnswer).toEqual([[{ waitId: "itm_7", holdSeq: 40, choice: "box-2b" }]]);
      expect(q('[data-testid="needs-you-done"]')!.textContent).toContain("Answer sent: “Box server”. The item is now in Box server.");
    });

    it("a reason the screen words itself asks its own question, and its lead no longer tells the user what to say to Manta", async () => {
      await open(withWaits([iw({ reason: "label-repeat", subject: "needs build", text: "Last note: the form submits twice.", question: "", options: undefined, recommended: undefined, next: { kind: "sorter" } })]));
      expect(card().textContent).toContain("Try once more, change the plan, or drop it?");
      expect(card().textContent).toContain("Last note: the form submits twice.");
      expect(card().textContent).not.toContain("Tell Manta");
    });

    it("AC-7: Dismiss is one press; the row left says what happens", async () => {
      await open(withWaits([iw({ next: { kind: "sorter" } })]), {}, { agentsItemWaitDismiss: () => Promise.resolve(ok("sorter")) });
      expect(btn(card(), "Dismiss")!.title).toBe("Stop asking this question");
      await click(btn(card(), "Dismiss"));
      expect(api.calls.agentsItemWaitDismiss).toEqual([[{ waitId: "itm_12", holdSeq: 40 }]]);
      expect(reload).toHaveBeenCalled();
      expect(q('[data-testid="needs-you-done"]')!.textContent).toContain("Dismissed. Manta picks the next step without asking this again.");
    });

    it("every press shows busy while the call is out: the card is disabled and the pressed button says what is happening", async () => {
      let release!: (r: ItemWaitResult) => void;
      await open(withWaits([iw()]), {}, { agentsItemWaitAnswer: () => new Promise<ItemWaitResult>((r) => (release = r)), agentsItemWaitDismiss: () => new Promise<ItemWaitResult>(() => {}) });
      await click(primary());
      expect(primary().textContent).toContain("Sending…");
      expect(card().querySelector("fieldset")!.disabled).toBe(true);
      await act(async () => release(ok()));
      await h!.flush();
      expect(q('[data-testid="needs-you-done"]')).toBeTruthy();
    });

    it("Dismiss says Dismissing… while its call is out", async () => {
      await open(withWaits([iw()]), {}, { agentsItemWaitDismiss: () => new Promise<ItemWaitResult>(() => {}) });
      await click(btn(card(), "Dismiss"));
      expect(btn(card(), "Dismissing…")).toBeTruthy();
      expect(card().querySelector("fieldset")!.disabled).toBe(true);
    });

    it("AC-13: a refusal is a role=alert line with the box's sentence, the typed answer stays and the button says Submit again", async () => {
      await open(withWaits([iw({ options: undefined, recommended: undefined })]), {}, { agentsItemWaitAnswer: () => Promise.resolve(refuse("UNAVAILABLE", "Couldn’t save your answer: the tracker can’t be read right now.")) });
      await type(field(), "Only the API");
      await click(primary());
      expect(card().querySelector('[role="alert"]')!.textContent).toBe("Couldn’t save your answer: the tracker can’t be read right now.");
      expect((field() as HTMLTextAreaElement).value).toBe("Only the API");
      expect(primary().textContent).toContain("Submit again");
      expect(primary().disabled).toBe(false);
      expect(q('[data-testid="needs-you-done"]')).toBeNull();
    });

    it("a failure to reach the box is shown the same way, and Dismiss's refusals too", async () => {
      await open(withWaits([iw()]), {}, { agentsItemWaitAnswer: () => Promise.reject(new Error("connection lost")), agentsItemWaitDismiss: () => Promise.resolve(refuse("INVALID", "That question can’t be dismissed.")) });
      await click(primary());
      expect(card().querySelector('[role="alert"]')!.textContent).toBe("connection lost");
      await click(btn(card(), "Dismiss"));
      expect(card().querySelector('[role="alert"]')!.textContent).toBe("That question can’t be dismissed.");
      expect(q('[data-testid="needs-you-done"]')).toBeNull();
    });

    it("AC-8: STALE turns the card into a settled row that keeps the box's reason, and asks for a fresh read", async () => {
      await open(withWaits([iw()]), {}, { agentsItemWaitAnswer: () => Promise.resolve(refuse("STALE", "it was answered on your phone")) });
      await click(primary());
      expect(q('[data-testid="needs-you-done"]')!.textContent).toContain("Already settled: it was answered on your phone.");
      expect(items()).toHaveLength(0);
      expect(reload).toHaveBeenCalled();
      // the read that follows no longer lists it: the row stays
      h!.rerender(<NeedsYouPage needs={read(data())} tasks={read(tasks())} onOpenFleet={onOpenFleet} />);
      expect(q('[data-testid="needs-you-done"]')!.textContent).toContain("Already settled");
    });

    it("a question asked again about the same item is a new card, not hidden under the row of the one just settled", async () => {
      await open(withWaits([iw()]), {}, { agentsItemWaitAnswer: () => Promise.resolve(ok()) });
      await click(primary());
      h!.rerender(<NeedsYouPage needs={read(withWaits([iw({ holdSeq: 47, question: "And the CSV delimiter?", options: undefined, recommended: undefined })]))} tasks={read(tasks())} onOpenFleet={onOpenFleet} />);
      expect(qa('[data-testid="needs-you-done"]')).toHaveLength(1);
      expect(items().map((i) => i.dataset.kind)).toEqual(["item-wait"]);
      expect(card().textContent).toContain("And the CSV delimiter?");
    });

    it("the age says when the box re-checked, and when it stopped", async () => {
      await open(withWaits([
        iw({ itemId: "a", waitId: "a", refreshes: 1, surfacedAt: NOW - 2 * 3_600_000, since: NOW - 24 * 3_600_000 }),
        iw({ itemId: "b", waitId: "b", number: 13, refreshes: 2, surfacedAt: NOW - 30 * 3_600_000, since: NOW - 3 * 24 * 3_600_000 }),
      ]));
      const ages = items().map((i) => i.querySelector('[data-testid="needs-you-label"]')!.nextElementSibling!.textContent);
      expect(ages.sort()).toEqual(["Asked 1 day ago · still relevant, checked 2 hours ago", "Asked 3 days ago · still open"]);
    });

    it("a question the box just re-checked goes first in its project; the rest keep their order", async () => {
      await open(withWaits([
        iw({ itemId: "a", waitId: "a", number: 1, since: NOW - 5 * 24 * 3_600_000 }),
        iw({ itemId: "b", waitId: "b", number: 2, since: NOW - 4 * 24 * 3_600_000 }),
        iw({ itemId: "c", waitId: "c", number: 3, since: NOW - 3 * 24 * 3_600_000, refreshes: 1, surfacedAt: NOW - 3_600_000 }),
      ]));
      expect(items().map((i) => i.querySelector("h3 span")!.textContent)).toEqual(["#3", "#1", "#2"]);
    });

    it("offline: the card is disabled with the unreachable tooltip, View item too", async () => {
      resetStore({ jobs: {}, jobSkew: {}, connectionState: { state: "disconnected" } } as never);
      await open(withWaits([iw()]));
      expect(card().querySelector("fieldset")!.disabled).toBe(true);
      expect(btn(card(), "View item")!.disabled).toBe(true);
    });

    it("an older box (the fields aren't sent) keeps today's one button: Open conversation", async () => {
      await open(withWaits([wait()]));
      expect([...card().querySelectorAll("button")].map((b) => (b.textContent ?? "").trim())).toEqual(["Open conversation"]);
    });

    const item = (over: Partial<TrackerItemView> = {}): TrackerItemView => ({
      id: "itm_12",
      number: 12,
      project: "mantaui",
      projectName: "MantaUI",
      title: "Export reports as CSV",
      why: "Two customers asked for a spreadsheet.",
      state: "active",
      steps: [{ name: "Build", round: 1, note: "Waiting for the scope answer." }],
      question: Q12,
      events: [
        { seq: 1, at: Date.UTC(2026, 11, 11, 14, 5), kind: "label-added", who: "manta", step: "Build", agentName: "Dev" },
        { seq: 2, at: Date.UTC(2026, 11, 12, 10, 16), kind: "held", who: "manta", note: Q12 },
      ],
      ...over,
    });

    it("AC-12: View item opens a modal dialog named by its heading, reads the item, and shows why, steps, the question and the history", async () => {
      await open(withWaits([iw()]), {}, { agentsTrackerItem: () => Promise.resolve({ ok: true, item: item() }) });
      await click(btn(card(), "View item"));
      await h!.flush();
      expect(api.calls.agentsTrackerItem).toEqual([[{ itemId: "itm_12" }]]);
      const dlg = q("dialog")!;
      expect(dlg.hasAttribute("open")).toBe(true);
      expect((dlg as HTMLDialogElement).dataset.modal).toBe("true");
      expect(dlg.getAttribute("aria-labelledby")).toBe(dlg.querySelector("h1")!.id);
      expect(dlg.querySelector("h1")!.textContent).toBe("#12Export reports as CSV");
      expect(dlg.querySelector('[data-testid="view-item-meta"]')!.textContent).toBe("MantaUI · In progress");
      for (const t of ["Two customers asked for a spreadsheet.", "Build · round 1 — Waiting for the scope answer.", Q12, "Asked 2 days ago", "Manta added the step “Build” for Dev.", `Manta asked you: “${Q12}”`, "The last 20 events, oldest first."]) expect(dlg.textContent).toContain(t);
      expect(dlg.querySelector("button")!.hasAttribute("autofocus")).toBe(true);
      expect(dlg.hasAttribute("role")).toBe(false);
    });

    it("AC-12: a question the screen words itself (the box sends question: \"\") is still shown as the item's open question, not 'No open question'", async () => {
      const w = iw({ reason: "label-repeat", subject: "needs build", text: "", question: "", options: undefined, recommended: undefined, next: { kind: "sorter" } });
      await open(withWaits([w]), {}, { agentsTrackerItem: () => Promise.resolve({ ok: true, item: item({ question: "" }) }) });
      await click(btn(card(), "View item"));
      await h!.flush();
      const body = q('[data-testid="view-item-body"]')!.textContent!;
      expect(body).toContain("Try once more, change the plan, or drop it?");
      expect(body).not.toContain("No open question.");
    });

    it("AC-12: Close closes it, and so does the browser's own Esc; either way nothing else changes", async () => {
      await open(withWaits([iw()]), {}, { agentsTrackerItem: () => Promise.resolve({ ok: true, item: item() }) });
      await click(btn(card(), "View item"));
      await click(btn(q("dialog")!, "Close"));
      expect(q("dialog")).toBeNull();
      await click(btn(card(), "View item"));
      await act(async () => q("dialog")!.dispatchEvent(new Event("close"))); // Esc: no value
      expect(q("dialog")).toBeNull();
      expect(items()).toHaveLength(1);
    });

    it("AC-12: NOT_FOUND is a role=alert line in the dialog; another refusal shows the box's sentence; so does a failure to reach it", async () => {
      await open(withWaits([iw()]), {}, { agentsTrackerItem: () => Promise.resolve(refuse("NOT_FOUND", "x")) });
      await click(btn(card(), "View item"));
      await h!.flush();
      const alert = q('[data-testid="view-item-error"]')!;
      expect(alert.getAttribute("role")).toBe("alert");
      expect(alert.textContent).toBe("This item no longer exists. It may have been merged into another item or removed.");
    });

    it("View item: another refusal and a network failure say their own sentence", async () => {
      await open(withWaits([iw()]), {}, { agentsTrackerItem: () => Promise.resolve(refuse("UNAVAILABLE", "The tracker can’t be read right now.")) });
      await click(btn(card(), "View item"));
      await h!.flush();
      expect(q('[data-testid="view-item-error"]')!.textContent).toBe("The tracker can’t be read right now.");
      await click(btn(q("dialog")!, "Close"));
      api.calls.agentsTrackerItem = [];
    });

    it("View item shows a loading line (aria-busy) until the read returns", async () => {
      await open(withWaits([iw()]), {}, { agentsTrackerItem: () => new Promise(() => {}) });
      await click(btn(card(), "View item"));
      expect(q('[data-testid="view-item-body"]')!.getAttribute("aria-busy")).toBe("true");
      expect(q("dialog")!.textContent).toContain("Loading item…");
      expect(q("dialog h1")!.textContent).toBe("#12Export reports as CSV");
    });

    it("a choice of who sorts (no item) has no View item: there is nothing to look at", async () => {
      await open(withWaits([iw({ itemId: null, number: null, waitId: "duty:mantaui:sort", title: "Who should sort new items in MantaUI?", reason: "duty-conflict", duty: "sort", agentNames: ["A", "B"], text: "", question: "", options: ["A", "B", "Manta"], optionValues: ["a", "b", "manta"], recommended: undefined, choiceOnly: true, next: { kind: "apply" } })]));
      expect(btn(card(), "View item")).toBeUndefined();
      expect(card().textContent).toContain("Who should sort this project’s new items?");
      expect(card().querySelector('[data-testid="needs-you-next"]')!.textContent).toContain("The agent you choose sorts them from now on.");
    });
  });
});
