// ===== Fleet → Projects overview — the pure builder (docs/superpowers/specs/2026-11-29-fleet-projects-overview.md §5 FR-005) =====
//
// ONE function decides everything the page and the box's summary writer must agree on: which projects have a section, their status
// (Waiting on you / In progress / Waiting to start — from facts, never a model), what "Working now" lists, the decision card, the question line, the Quiet
// lines, and the header counts. The renderer builds the page from it; the box's writer (src/server/projectSummaries.mjs) reads the same
// answer to know which projects to summarise, so the two can never disagree. No DOM, no I/O.
//
// Round 7 (spec §13.4): a project whose only activity is an enabled routine or scheduled task is a Quiet line (its status never changes).
//
// Round 3 (user): the page is only about what is current — no ended or paused rows are listed anywhere; a paused task only ever shows
// as a project's Quiet line.

/** @typedef {import("./types").FleetTask} FleetTask */
/** @typedef {import("./types").FleetTasks} FleetTasks */
/** @typedef {import("./types").FleetProject} FleetProject */
/** @typedef {import("./types").NeedsYou} NeedsYou */
/** @typedef {{ title: string, who: string, at: number, more: number, ask: "decision" | "ok" }} DecisionCard */
/** @typedef {{ key: string, text: string, startedAt: number | null, task: FleetTask }} WorkingLine */
/** @typedef {{ agentSlug: string, name: string, lines: WorkingLine[] }} WorkingAgent */
/** @typedef {{ slug: string, name: string, status: "waiting" | "in-progress" | "waiting-to-start", running: FleetTask[], working: WorkingAgent[], decision: DecisionCard | null, question: { text: string } | null, project: FleetProject | null, summary: import("./types").FleetProjectSummary | null, finishedToday: number }} ProjectSection */
/** @typedef {{ slug: string, name: string, kind: "paused" | "summary" | "ended" | "none", text: string, at: number | null, sortAt: number | null, items: import("./types").FleetProjectItems | null }} QuietLine */
/** @typedef {{ sections: ProjectSection[], unassigned: { working: WorkingAgent[], running: FleetTask[] } | null, loose: DecisionCard | null, quiet: QuietLine[], counts: { projects: number, agents: number, tasks: number }, header: string, anyDecision: boolean, empty: boolean }} ProjectsOverview */

/** The title of a change item: what the user is asked to approve. */
export function changeTodo(change) {
  if (change.origin?.kind === "template-update") return `Approve the built-in update to ${change.agentName}?`;
  if (change.origin?.kind === "learned") return `Approve what ${change.agentName} learned?`;
  return change.kind === "create" ? `Approve creating ${change.agentName}?` : `Approve the change to ${change.agentName}?`;
}

/** The title of a question the tracker holds for the user: the item ("#17 New headline"), or the question itself when it isn't about one item. */
export const itemWaitTitle = (w) => (w.number != null ? `#${w.number} ${w.title}` : w.title);

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const isRunning = (t) => t.status !== "paused-by-you";
const rowKeyOf = (t) => t.key || t.jobId;

/**
 * The decisions waiting for the user, each with the project it belongs to (null: none): a change waiting for a click, a task that
 * ended on a decision and was not reviewed yet, an agent asking in its own conversation. Counted exactly as the sidebar does
 * (`needsCounts`); a task's open questions are never decisions.
 * An item the tracker holds for the user's OK (`itemWaits`) is a decision too: Manta asks, in the project it belongs to.
 * @returns {Array<{ id: string, project: string | null, title: string, who: string, at: number, ask: "decision" | "ok" }>}
 */
export function decisionsOf(needs, agentName) {
  if (!needs) return [];
  const out = [];
  for (const c of needs.changes ?? []) out.push({ id: c.id, project: needs.changeProjects?.[c.id] ?? null, title: changeTodo(c), who: c.agentName || agentName(c.slug ?? ""), at: c.createdAt ?? 0, ask: "decision" });
  for (const r of needs.reviews ?? []) if (r.endedBlocked === true) out.push({ id: r.jobId, project: r.project ?? null, title: r.name, who: agentName(r.agentSlug), at: r.finishedAt ?? 0, ask: "decision" });
  for (const q of needs.chatQuestions ?? []) out.push({ id: q.id, project: null, title: q.question, who: q.agentName || agentName(q.slug), at: q.askedAt ?? 0, ask: "decision" });
  for (const w of needs.itemWaits ?? []) out.push({ id: w.itemId ?? `${w.reason}:${w.project ?? ""}:${w.since}`, project: w.project ?? null, title: itemWaitTitle(w), who: "Manta", at: w.since ?? 0, ask: "ok" });
  return out;
}

/** The newest decision, who waits, and how many more there are. */
function cardOf(list) {
  if (list.length === 0) return null;
  const sorted = [...list].sort((a, b) => b.at - a.at);
  return { title: sorted[0].title, who: sorted[0].who, at: sorted[0].at, more: sorted.length - 1, ask: sorted[0].ask };
}

/** A line's text without a dangling separator ("Routine · Daily pulse ·" → "Routine · Daily pulse"): nothing follows it, so it says nothing. */
const trimDangling = (text) => (typeof text === "string" ? text.replace(/(?:\s+[·•|:–—-]|\s*[·•|:])+\s*$/u, "").trim() : text);
/** A start time is a real positive instant or null: a missing / 0 value must never turn into a duration since 1970. */
const startOf = (ms) => (Number.isFinite(ms) && ms > 0 ? ms : null);

/** Working now: each agent once (the one with the newest task first), then one line per running row, newest first. */
function workingOf(running, phrases, agentName) {
  const byAgent = new Map();
  for (const t of [...running].sort((a, b) => (startOf(b.startedAt) ?? 0) - (startOf(a.startedAt) ?? 0))) {
    const slug = t.agentSlug;
    const entry = byAgent.get(slug) ?? { agentSlug: slug, name: agentName(slug), lines: [] };
    const key = rowKeyOf(t);
    entry.lines.push({ key, text: trimDangling(phrases?.[key] || t.title) || t.title, startedAt: startOf(t.startedAt), task: t });
    byAgent.set(slug, entry);
  }
  return [...byAgent.values()];
}

/** The box's fixed outcome sentences ("It …", "Its …") read as one sentence after "<title>: ". */
const lowerFirst = (text) => (text ? text[0].toLowerCase() + text.slice(1) : text);

const byNameThen = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {{ tasks: FleetTasks, needs: NeedsYou | null | undefined, agentName: (slug: string) => string }} input
 * @returns {ProjectsOverview | null} null: an older box (the read has no `projects`) — the page shows today's grouped rows
 */
export function buildProjectsOverview({ tasks, needs, agentName }) {
  if (!tasks || !Array.isArray(tasks.projects)) return null;
  const listed = new Map(tasks.projects.map((p) => [p.slug, p]));
  const decisions = decisionsOf(needs, agentName);

  const runningBy = new Map(); // slug → in-progress rows
  const pausedBy = new Map(); // slug → paused rows
  const unassignedRunning = [];
  const names = new Map();
  for (const t of tasks.running ?? []) {
    if (!t.project) {
      if (isRunning(t)) unassignedRunning.push(t);
      continue;
    }
    if (t.projectName && !names.has(t.project)) names.set(t.project, t.projectName);
    const into = isRunning(t) ? runningBy : pausedBy;
    into.set(t.project, [...(into.get(t.project) ?? []), t]);
  }
  const decisionsBy = new Map();
  const unTied = [];
  for (const d of decisions) {
    if (!d.project) unTied.push(d);
    else decisionsBy.set(d.project, [...(decisionsBy.get(d.project) ?? []), d]);
  }
  const questionsBy = new Map();
  for (const q of needs?.questions ?? []) {
    if (!q.project || q.state !== "open") continue;
    questionsBy.set(q.project, [...(questionsBy.get(q.project) ?? []), q]);
  }
  const doneToday = new Map();
  for (const e of tasks.ended ?? []) if (e.project && e.outcome === "done") doneToday.set(e.project, (doneToday.get(e.project) ?? 0) + 1);

  // every project that can show up: listed by the box, or seen in a row or a decision (defensive: the box lists them all)
  const slugs = new Set([...listed.keys(), ...runningBy.keys(), ...pausedBy.keys(), ...decisionsBy.keys()]);
  const nameOf = (slug) => listed.get(slug)?.name ?? names.get(slug) ?? slug;

  /** @type {ProjectSection[]} */
  const sections = [];
  /** @type {QuietLine[]} */
  const quiet = [];
  for (const slug of slugs) {
    const project = listed.get(slug) ?? null;
    const running = runningBy.get(slug) ?? [];
    const decisionList = decisionsBy.get(slug) ?? [];
    // a project with an item in progress is a section even when no task runs right now (its next step may be waiting for a free slot)
    if (decisionList.length > 0 || running.length > 0 || (project?.items?.active ?? 0) > 0) {
      const summary = project?.summary ?? null;
      const qs = [...(questionsBy.get(slug) ?? [])].sort((a, b) => (b.askedAt ?? 0) - (a.askedAt ?? 0));
      const first = qs[0]?.questions?.[0]?.question;
      sections.push({
        slug,
        name: nameOf(slug),
        // from facts: a decision wins; "In progress" only while a task runs in the project; open work items with nothing running are waiting to start
        status: decisionList.length > 0 ? "waiting" : running.length > 0 ? "in-progress" : "waiting-to-start",
        running,
        working: workingOf(running, summary?.phrases, agentName),
        decision: cardOf(decisionList),
        question: first ? { text: first } : null,
        project,
        summary,
        finishedToday: doneToday.get(slug) ?? 0,
      });
      continue;
    }
    const paused = [...(pausedBy.get(slug) ?? [])].sort((a, b) => (b.pausedAt ?? 0) - (a.pausedAt ?? 0))[0];
    if (paused) {
      // the line says when it was paused, but the project sorts by its latest activity (a completion after the pause counts)
      const latest = Math.max(paused.pausedAt ?? 0, project?.lastEnded?.endedAt ?? 0, project?.summary?.writtenAt ?? 0);
      quiet.push({ slug, name: nameOf(slug), kind: "paused", text: `Paused by you: ${paused.title}`, at: paused.pausedAt ?? null, sortAt: latest || null, items: project?.items ?? null });
      continue;
    }
    // nothing running, paused, waiting, recent, scheduled or in the tracker: not shown at all
    if (!project?.activeWithin7d && !project?.scheduled && !((project?.items?.open ?? 0) > 0)) continue;
    const items = project?.items ?? null;
    // a version 2 summary's Quiet line is its TITLE; one written by version 1 (no title) shows its text (spec §13.4)
    const line = project.summary?.title || project.summary?.text;
    const stored = line && project.summary?.writtenAt != null ? { text: line, at: project.summary.writtenAt } : null;
    // a Quiet project has no decision waiting: a task that stopped on one must not read as if something still needs the user
    const last = project.lastEnded;
    const ended = last ? { text: last.endedOnDecision ? `Last work: ${last.title}` : `${last.title}: ${lowerFirst(last.sentence)}`, at: last.endedAt } : null;
    if (stored && (!ended || stored.at >= ended.at)) quiet.push({ slug, name: nameOf(slug), kind: "summary", ...stored, sortAt: stored.at, items });
    else if (ended) quiet.push({ slug, name: nameOf(slug), kind: "ended", ...ended, sortAt: ended.at, items });
    else quiet.push({ slug, name: nameOf(slug), kind: "none", text: project?.scheduled ? "Scheduled work is set up for this project." : "Nothing is running.", at: null, sortAt: null, items });
  }
  const rank = { waiting: 0, "in-progress": 1, "waiting-to-start": 2 };
  sections.sort((a, b) => rank[a.status] - rank[b.status] || b.running.length - a.running.length || byNameThen(a.name, b.name));
  quiet.sort((a, b) => (b.sortAt ?? -Infinity) - (a.sortAt ?? -Infinity) || byNameThen(a.name, b.name));

  const unassigned = unassignedRunning.length > 0 ? { running: unassignedRunning, working: workingOf(unassignedRunning, null, agentName) } : null;
  // the header counts projects, so every number comes from project sections only (the unassigned group is listed, not counted)
  const allRunning = sections.flatMap((s) => s.running);
  const counts = { projects: sections.length, agents: new Set(allRunning.map((t) => t.agentSlug)).size, tasks: allRunning.length };
  const header = [counts.projects > 0 ? plural(counts.projects, "active project", "active projects") : "", counts.tasks > 0 ? `${plural(counts.agents, "agent", "agents")} on ${plural(counts.tasks, "task", "tasks")}` : ""].filter(Boolean).join(" · ");
  const loose = cardOf(unTied);
  return {
    sections,
    unassigned,
    loose,
    quiet,
    counts,
    header,
    anyDecision: decisions.length > 0,
    empty: sections.length === 0 && !unassigned && !loose,
  };
}

/** The factual line shown until a summary exists (§6.5): zero parts are left out; all zero reads "Nothing is running right now." */
export function projectFactualLine({ agents, waiting, doneToday }) {
  const parts = [];
  if (agents > 0) parts.push(agents === 1 ? "1 agent is working on this project." : `${agents} agents are working on this project.`);
  if (waiting) parts.push("It’s waiting on your decision.");
  if (doneToday > 0) parts.push(doneToday === 1 ? "1 task finished today." : `${doneToday} tasks finished today.`);
  return parts.length > 0 ? parts.join(" ") : "Nothing is running right now.";
}
