// @vitest-environment jsdom
//
// The work tracker's pieces on Fleet (docs/screens/tracker/design.md §1, §2): the counts line of a project and the item line of a running
// row, and the Projects builder's rules that go with them (an item in progress keeps a project a section; an item waiting on the user makes it
// "Waiting on you", with the same decision card). Drawn from the pure builder's own output, never a live box.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, FleetProject, FleetTask, FleetTasks, NeedsYou, NeedsYouItemWait } from "../../shared/types";
import { mount, type Harness } from "../testHarness";
import { buildProjectsOverview, decisionsCard, needsCounts, needsTop } from "./fleetView";
import { TaskRow } from "./FleetRows";
import { ProjectsView } from "./FleetProjects";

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
  it("a project with an item in progress and nothing running is a section, 'In progress'; with only items to do it is a Quiet line; with neither it is not shown", () => {
    const o = buildProjectsOverview({ tasks: tasks({ projects: [project({ items: { open: 4, active: 2, dueFollowUps: 0 } }), project({ slug: "capo", name: "Capo", activeWithin7d: false, items: { open: 3, active: 0, dueFollowUps: 0 } }), project({ slug: "leasebot", name: "Leasebot", activeWithin7d: false })] }), needs: needs(), agentName: name })!;
    expect(o.sections.map((s) => [s.slug, s.status, s.running.length])).toEqual([["ronda", "in-progress", 0]]);
    expect(o.quiet.map((q) => [q.slug, q.items])).toEqual([["capo", { open: 3, active: 0, dueFollowUps: 0 }]]);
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

describe("ProjectsView: the counts line and the decision card's words", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  function render(t: FleetTasks, n: NeedsYou) {
    const overview = buildProjectsOverview({ tasks: t, needs: n, agentName: name })!;
    h = mount(
      <ProjectsView overview={overview} now={NOW} offline={false} infoOf={() => info} canOpen={() => false} busyId={null} onDetails={() => {}} onOpen={() => {}} onOpenNeeds={vi.fn()} decisions={null} outcomes={new Map()} />,
    );
    return h;
  }
  const lines = () => [...h!.container.querySelectorAll<HTMLElement>('[data-testid="fleet-tracker-counts"]')];

  it("'In the tracker: 2 in progress · 4 to do' after the summary, before the decision card and Working now", () => {
    render(tasks({ projects: [project({ items: { open: 4, active: 2, dueFollowUps: 0 } })], running: [task()] }), needs());
    const line = lines()[0];
    expect(line.textContent).toBe("In the tracker: 2 in progress · 4 to do");
    expect(line.querySelectorAll("span.tabular-nums").length).toBe(2);
    const body = h!.container.querySelector('[data-testid="fleet-project"]')!;
    const working = body.querySelector('[data-testid="fleet-working"]')!;
    expect(line.compareDocumentPosition(working) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(body.querySelector('[data-testid="fleet-summary"]')!.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("zero parts are left out, and the line is not drawn at all with both zero or without items", () => {
    render(tasks({ projects: [project({ items: { open: 4, active: 0, dueFollowUps: 0 } }), project({ slug: "capo", name: "Capo", items: { open: 0, active: 1, dueFollowUps: 0 } }), project({ slug: "leasebot", name: "Leasebot", items: { open: 0, active: 0, dueFollowUps: 3 } }), project({ slug: "atlas", name: "Atlas" })], running: [task({ project: "ronda" }), task({ jobId: "j2", rootJobId: "j2", project: "capo", projectName: "Capo" }), task({ jobId: "j3", rootJobId: "j3", project: "leasebot", projectName: "Leasebot" }), task({ jobId: "j4", rootJobId: "j4", project: "atlas", projectName: "Atlas" })] }), needs());
    // sections are in the page's own order (by name here): Capo, then Ronda
    expect(lines().map((l) => l.textContent)).toEqual(["In the tracker: 1 in progress", "In the tracker: 4 to do"]);
  });

  it("large numbers stay on one line of tabular figures", () => {
    render(tasks({ projects: [project({ items: { open: 148, active: 12, dueFollowUps: 0 } })], running: [task()] }), needs());
    expect(lines()[0].textContent).toBe("In the tracker: 12 in progress · 148 to do");
  });

  it("an active item with nothing running keeps the existing empty line under Working now", () => {
    render(tasks({ projects: [project({ items: { open: 1, active: 1, dueFollowUps: 0 } })] }), needs());
    expect(h!.container.querySelector('[data-testid="fleet-project-status"]')!.textContent).toContain("In progress");
    expect(h!.container.querySelector('[data-testid="fleet-working-none"]')!.textContent).toBe("Nobody is working on Ronda right now.");
  });

  it("a Quiet row carries the line as a second line under its text", () => {
    render(tasks({ projects: [project({ slug: "capo", name: "Capo", activeWithin7d: false, items: { open: 3, active: 0, dueFollowUps: 0 } })] }), needs());
    const row = h!.container.querySelector('[data-testid="fleet-quiet-row"]')!;
    expect(row.textContent).toContain("Nothing is running.");
    expect(row.querySelector('[data-testid="fleet-tracker-counts"]')!.textContent).toBe("In the tracker: 3 to do");
  });

  it("an item waiting on the user: the project says 'Waiting on you', the card says 'Manta is waiting for your OK', 'Nobody is working…' keeps its words", () => {
    render(tasks({ projects: [project({ items: { open: 0, active: 1, dueFollowUps: 0 } })] }), needs({ itemWaits: [wait()], count: 1 }));
    expect(h!.container.querySelector('[data-testid="fleet-project-status"]')!.textContent).toContain("Waiting on you");
    const card = h!.container.querySelector('[data-testid="fleet-decision"]')!;
    expect(card.textContent).toContain("#17 New headline for the pricing page");
    expect(card.textContent).toContain("Manta is waiting for your OK · 2h ago");
    expect(card.textContent).not.toContain("your decision");
    expect(h!.container.querySelector('[data-testid="fleet-working-none"]')!.textContent).toBe("Nobody is working on Ronda right now — it’s waiting on your decision.");
  });

  it("a decision that is not about a tracked item keeps its words", () => {
    render(tasks({ projects: [project()] }), needs({ changes: [{ id: "c1", kind: "update", slug: "dev", agentName: "Dev", createdAt: NOW - HOUR, origin: { kind: "job" } } as never], changeProjects: { c1: "ronda" } }));
    expect(h!.container.querySelector('[data-testid="fleet-decision"]')!.textContent).toContain("Dev is waiting for your decision");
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
