// @vitest-environment jsdom
//
// The work tracker's pieces on Fleet (docs/screens/tracker/design.md §1, §2): the counts line of a project and the item line of a running
// row, and the Projects builder's rules that go with them (an item in progress keeps a project a section; an item waiting on the user makes it
// "Waiting on you", with the same decision card). Drawn from the pure builder's own output, never a live box.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, FleetBudgetPause, FleetProject, FleetProjectWork, FleetTask, FleetTasks, NeedsYou, NeedsYouItemWait } from "../../shared/types";
import { mount, type Harness } from "../testHarness";
import { buildProjectsOverview, decisionsCard, needsCounts, needsTop } from "./fleetView";
import { TaskRow } from "./FleetRows";
import { ProjectsView } from "./FleetProjects";
import { formatResumes } from "../backgroundWorkFormat";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const name = (slug: string) => (slug === "dev" ? "Dev" : slug);
const info: AgentInfo = { slug: "dev", name: "Dev", description: "Dev", isolation: "worktree", model: null, color: "#336699", builtIn: false, role: "specialist", useWhen: null, notFor: null, notice: null };

const project = (over: Partial<FleetProject> = {}): FleetProject => ({ slug: "ronda", name: "Ronda", summary: null, lastEnded: null, activeWithin7d: true, ...over });
const task = (over: Partial<FleetTask> = {}): FleetTask => ({ jobId: "job1", rootJobId: "job1", title: "Fix the table", agentSlug: "dev", project: "ronda", projectName: "Ronda", startedAt: NOW - 20 * 60_000, branch: null, askedBy: { by: "you" }, status: "in-progress", pausedAt: null, ...over });
const tasks = (over: Partial<FleetTasks> = {}): FleetTasks => ({ asOf: NOW, running: [], ended: [], cap: 10, full: false, projects: [], ...over });
const needs = (over: Partial<NeedsYou> = {}): NeedsYou => ({ questions: [], changes: [], reviews: [], count: 0, ...over });
const wait = (over: Partial<NeedsYouItemWait> = {}): NeedsYouItemWait => ({ itemId: "itm_17", number: 17, project: "ronda", title: "New headline for the pricing page", reason: "user-visible", text: "", since: NOW - 2 * HOUR, ...over });

describe("the Projects builder with tracked items", () => {
  it("a project with an item in progress and nothing running is a section, 'Waiting to start'; with only items to do it is a Quiet line; with neither it is not shown", () => {
    const o = buildProjectsOverview({ tasks: tasks({ projects: [project({ items: { open: 4, active: 2, dueFollowUps: 0 } }), project({ slug: "capo", name: "Capo", activeWithin7d: false, items: { open: 3, active: 0, dueFollowUps: 0 } }), project({ slug: "leasebot", name: "Leasebot", activeWithin7d: false })] }), needs: needs(), agentName: name })!;
    expect(o.sections.map((s) => [s.slug, s.status, s.running.length])).toEqual([["ronda", "waiting-to-start", 0]]);
    expect(o.quiet.map((q) => [q.slug, q.items])).toEqual([["capo", { open: 3, active: 0, dueFollowUps: 0 }]]);
  });

  it("a project is 'In progress' only while a task runs in it, and 'In progress' comes before 'Waiting to start'; a decision still wins", () => {
    const o = buildProjectsOverview({
      tasks: tasks({
        projects: [project({ slug: "atlas", name: "Atlas", items: { open: 0, active: 1, dueFollowUps: 0 } }), project({ items: { open: 0, active: 1, dueFollowUps: 0 } }), project({ slug: "capo", name: "Capo", items: { open: 0, active: 1, dueFollowUps: 0 } })],
        running: [task({ project: "ronda" })],
      }),
      needs: needs({ itemWaits: [wait({ project: "capo" })], count: 1 }),
      agentName: name,
    })!;
    expect(o.sections.map((s) => [s.slug, s.status])).toEqual([["capo", "waiting"], ["ronda", "in-progress"], ["atlas", "waiting-to-start"]]);
  });

  it("an item waiting on the user makes its project 'Waiting on you', with the decision card naming the item and Manta, asking for an OK", () => {
    const o = buildProjectsOverview({ tasks: tasks({ projects: [project()] }), needs: needs({ itemWaits: [wait(), wait({ itemId: "b", number: 18, since: NOW - 5 * HOUR }), wait({ itemId: "c", number: 19, since: NOW - 6 * HOUR })] }), agentName: name })!;
    const s = o.sections[0];
    expect(s.status).toBe("waiting");
    expect(s.decision).toEqual({ title: "#17 New headline for the pricing page", who: "Manta", at: NOW - 2 * HOUR, more: 2, ask: "ok" });
    expect(o.anyDecision).toBe(true);
  });

  it("a question that isn't about one item is a decision under its project; an unplaced item is a loose decision", () => {
    const o = buildProjectsOverview({ tasks: tasks({ projects: [project()] }), needs: needs({ itemWaits: [wait({ itemId: null, number: null, reason: "duty-conflict", title: "Who should sort new items in Ronda?" }), wait({ itemId: "z", number: null, project: null, title: "Loose end", reason: "no-project" })] }), agentName: name })!;
    expect(o.sections[0].decision?.title).toBe("Who should sort new items in Ronda?");
    expect(o.loose?.title).toBe("Loose end");
  });

  it("the page-level card, the header count and the sidebar number count them with the other decisions; and say what the first is", () => {
    const n = needs({ itemWaits: [wait(), wait({ itemId: "b", number: 18 })], count: 2 });
    expect(needsCounts(n)).toEqual({ decisions: 2, questions: 0 });
    expect(needsTop(n, name)).toEqual({ heading: "2 decisions are waiting for you", detail: "Manta is waiting for your OK on #17 New headline for the pricing page, and 1 other" });
    const card = decisionsCard(n, name, (slug) => (slug === "ronda" ? "Ronda" : null), NOW)!;
    expect(card.heading).toBe("2 decisions are waiting for you");
    expect(card.items[0]).toEqual({ id: "itm_17", title: "#17 New headline for the pricing page", meta: "Manta · 2 hours ago · Ronda" });
  });

  it("an older box (no items, no itemWaits) builds the page it always did", () => {
    const o = buildProjectsOverview({ tasks: tasks({ projects: [project({ activeWithin7d: false })] }), needs: needs(), agentName: name })!;
    expect(o.sections).toEqual([]);
    expect(o.quiet).toEqual([]);
  });
});

const W = (over: Partial<FleetProjectWork> = {}): FleetProjectWork => ({ running: 0, waiting: 0, waitingBackground: 0, waitingMarks: [], manta: [], noNext: 0, noNextSorting: 0, noNextItems: [], toDo: 0, you: 0, ...over });
const itemsOf = (work: FleetProjectWork) => ({ open: work.toDo, active: work.running + work.waiting + work.noNext, dueFollowUps: 0, work });
/** The box's resume instant as the user reads it (local time): the tests compare against the app's own clock format, not a fixed zone. */
const RESUMES = formatResumes(NOW + 2 * HOUR, NOW);
const PAUSE: FleetBudgetPause = { paused: { reason: "level-cap", windowKey: "five", value: 10, resumesAt: NOW + 2 * HOUR }, plan: { adapter: "claude", fallback: false, paused: null, windows: [{ key: "five", kind: "session", label: "5-hour", pct: 40, bgPct: 10, cap: 10, projectedPct: null, resetsAt: null, windowStart: null, spanMs: 5 * HOUR }] }, dailyCapUsd: 5 };

describe("ProjectsView: status, the pause line and the decision card's words", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  function render(t: FleetTasks, n: NeedsYou, extra: Partial<Parameters<typeof ProjectsView>[0]> = {}) {
    const overview = buildProjectsOverview({ tasks: t, needs: n, agentName: name })!;
    h = mount(
      <ProjectsView overview={overview} now={NOW} offline={false} infoOf={() => info} canOpen={() => false} busyId={null} onDetails={() => {}} onOpen={() => {}} onOpenNeeds={vi.fn()} decisions={null} {...extra} />,
    );
    return h;
  }
  const $ = (id: string) => h!.container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const status = () => $("fleet-project-status")!.textContent;

  it("work items are not drawn anywhere (consolidated work, phase 1): no block, no counts line, no Quiet-row line, no 'couldn't read' note — however many items the box reports", () => {
    render(tasks({ projects: [project({ items: itemsOf(W({ running: 2, waiting: 1, toDo: 4, you: 1 })) }), project({ slug: "capo", name: "Capo", activeWithin7d: false, items: itemsOf(W({ toDo: 3 })) })], running: [task()] }), needs());
    for (const id of ["fleet-work-items", "fleet-work-line", "fleet-work-details", "fleet-work-none", "fleet-quiet-work", "fleet-work-unreadable", "fleet-more", "fleet-outcome"]) expect($(id), id).toBeNull();
    expect(h!.container.textContent).not.toMatch(/Work items|More details/);
    // what stays: the status, Working now, and the Quiet row's own line
    expect($("fleet-project-status")).not.toBeNull();
    expect($("fleet-working")).not.toBeNull();
    expect(h!.container.querySelectorAll('[data-testid="fleet-quiet-row"]').length).toBe(1);
  });

  it("the status is 'In progress' (the blue pulsing dot) only while a task runs, else 'Waiting to start' (the hollow ring)", () => {
    render(tasks({ projects: [project({ items: itemsOf(W({ waiting: 2 })) })] }), needs());
    expect(status()).toBe("Waiting to start");
    expect($("fleet-project-status")!.querySelector('[data-status="halted"]')).not.toBeNull();
    h!.unmount();
    render(tasks({ projects: [project({ items: itemsOf(W({ running: 1 })) })], running: [task()] }), needs());
    expect(status()).toBe("In progress");
    expect($("fleet-project-status")!.querySelector('[data-status="run"]')).not.toBeNull();
  });

  it("a project whose queued task has waited says how long and why on its status, and only that wording changes", () => {
    const oldestWait = { since: NOW - 14 * HOUR, kind: "budget" as const };
    render(tasks({ projects: [project({ items: itemsOf(W({ waiting: 2, oldestWait })) })] }), needs());
    expect(status()).toBe("Waiting 14 h — background budget");
    expect($("fleet-project-status")!.querySelector('[data-status="halted"]')).not.toBeNull();
    h!.unmount();
    render(tasks({ projects: [project({ items: itemsOf(W({ running: 1, waiting: 1, oldestWait })) })], running: [task()] }), needs());
    expect(status()).toBe("In progress · another item waiting 14 h — background budget");
    h!.unmount();
    // under an hour, or a box that doesn't say: the words are the old ones
    render(tasks({ projects: [project({ items: itemsOf(W({ waiting: 1, oldestWait: { since: NOW - 20 * 60_000, kind: "budget" } })) })] }), needs());
    expect(status()).toBe("Waiting to start");
  });

  it("while background work is paused, the page says so ONCE at the top, with the Settings wording and its link; projects only say waiting", () => {
    render(
      tasks({ projects: [project({ items: itemsOf(W({ waiting: 2, waitingBackground: 2 })) }), project({ slug: "capo", name: "Capo", items: itemsOf(W({ waiting: 1, waitingBackground: 1 })) })] }),
      needs(),
      { budget: PAUSE },
    );
    const lineEls = h!.container.querySelectorAll('[data-testid="fleet-budget-line"]');
    expect(lineEls.length).toBe(1);
    expect(lineEls[0].textContent).toContain(`Background work is paused. It has used its share of your 5-hour window (10%). It resumes ${RESUMES} when that window resets.`);
    expect(lineEls[0].querySelector('button[aria-label="Background work settings"]')).not.toBeNull();
    expect(h!.container.querySelector('[data-testid="fleet-project"]')!.compareDocumentPosition(lineEls[0]) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(h!.container.querySelectorAll('[data-testid="fleet-working-none"]')[0].textContent).toBe(`Nobody is working on Capo right now — background work is paused; it resumes ${RESUMES}.`);
  });

  it("no budget line when nothing is paused or the box doesn't say", () => {
    render(tasks({ projects: [project({ items: itemsOf(W({ toDo: 1 })) })], running: [task()] }), needs(), { budget: null });
    expect($("fleet-budget-line")).toBeNull();
    h!.unmount();
    render(tasks({ projects: [project({ items: itemsOf(W({ toDo: 1 })) })], running: [task()] }), needs());
    expect($("fleet-budget-line")).toBeNull();
  });

  it("an item waiting on the user: the project says 'Waiting on you', the card says 'Manta is waiting for your OK', 'Nobody is working…' keeps its words", () => {
    render(tasks({ projects: [project({ items: itemsOf(W({ you: 1, noNext: 1, noNextItems: [3] })) })] }), needs({ itemWaits: [wait()], count: 1 }));
    expect(status()).toContain("Waiting on you");
    const card = $("fleet-decision")!;
    expect(card.textContent).toContain("#17 New headline for the pricing page");
    expect(card.textContent).toContain("Manta is waiting for your OK · 2h ago");
    expect(card.textContent).not.toContain("your decision");
    expect($("fleet-working-none")!.textContent).toBe("Nobody is working on Ronda right now — it’s waiting on your decision.");
  });

  it("a decision that is not about a tracked item keeps its words", () => {
    render(tasks({ projects: [project()] }), needs({ changes: [{ id: "c1", kind: "update", slug: "dev", agentName: "Dev", createdAt: NOW - HOUR, origin: { kind: "job" } } as never], changeProjects: { c1: "ronda" } }));
    expect($("fleet-decision")!.textContent).toContain("Dev is waiting for your decision");
  });
});

describe("the item line on a running row", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  function row(t: FleetTask) {
    h = mount(
      <ul>
        <TaskRow task={t} by="projects" info={info} now={NOW} selected={false} offline={false} resumeBlocked={null} openBusy={false} canOpen={false} actionBusy={false} error={null} onDetails={() => {}} onOpen={() => {}} onResume={() => {}} onRetryStop={() => {}} />
      </ul>,
    );
    return h.container.querySelector<HTMLElement>('[data-testid="fleet-task-item"]');
  }

  it("'For #14 · Second confirmation email' after the one-liner; the full title in its tooltip", () => {
    const line = row(task({ oneLiner: "Writing the email template", item: { number: 14, title: "Second confirmation email after signup" } }))!;
    expect(line.textContent).toBe("For #14·Second confirmation email after signup");
    expect(line.querySelector("span.truncate")!.getAttribute("title")).toBe("Second confirmation email after signup");
    const oneLiner = h!.container.querySelector('[data-testid="fleet-task-line"]')!;
    expect(oneLiner.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("just 'For #14' when the task's title is the item's", () => {
    expect(row(task({ title: "Second confirmation email", item: { number: 14, title: " second confirmation EMAIL " } }))!.textContent).toBe("For #14");
  });

  it("a task for no item has no line, and the row is as it was", () => {
    expect(row(task())).toBeNull();
    expect(h!.container.querySelector('[data-testid="fleet-task-row"]')).toBeTruthy();
  });

  it("it is not a control: the row's own title still opens Details", () => {
    const line = row(task({ item: { number: 3, title: "x" } }))!;
    expect(line.querySelector("button, a")).toBeNull();
  });
});
