// report.mjs — the sorting report: what a plan run decided, per project, readable as JSON (`topics:migration`) and as a Markdown file beside the
// store. Pure. It names topic titles and "where it stood" (cut to 200 characters), conversation titles of what is left alone, and counts; it never
// carries the text of a message. `report.plan` is a function of the plan only (the same inputs give the same plan section); `report.run` holds what
// is particular to this run: when it ran, how long it took, what it spent.
import { PLANNER_VERSION } from "./unitPlan.mjs";

const cut = (s, n = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const countBy = (xs) => xs.reduce((o, x) => ((o[x] = (o[x] ?? 0) + 1), o), {});
/** What the project's chips would show on the first day: every topic that is not done (waiting + in progress + open). */
const activeCounts = (topics) => {
  const n = (status) => topics.filter((t) => t.status === status).length;
  return { total: n("waiting") + n("inProgress") + n("open"), waiting: n("waiting"), inProgress: n("inProgress"), open: n("open") };
};
const sortKeys = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => (a[0] < b[0] ? -1 : 1)));

/**
 * @param {{ run: { runId: string, version: number, startedAt: number }, units: { unitKey: string, state: string, plan: object|null, error: string|null }[],
 *   context: { totals?: { sessions: number }, present?: string[], now: number }, finishedAt: number, caps?: object,
 *   overLimit?: { total: number, byReason: Record<string, number> }|null }} a  `overLimit`: model calls a re-sort made over a background-limit refusal
 */
export function buildReport({ run, units, context, finishedAt, caps, overLimit = null }) {
  const plans = units.filter((u) => u.state === "planned" && u.plan);
  const failed = units.filter((u) => u.state === "failed");
  const chats = plans.map((u) => u.plan).filter((p) => p.kind === "chat");
  const threads = plans.map((u) => u.plan).filter((p) => p.kind === "thread");
  const others = plans.map((u) => u.plan).filter((p) => p.kind !== "chat" && p.kind !== "thread");
  const all = [...chats, ...others];

  const byProject = new Map();
  const project = (slug) => {
    if (!byProject.has(slug)) byProject.set(slug, { project: slug, chat: null, topics: [], sourceConversations: [], attachedWork: 0, routineRuns: 0, hiddenRows: 0 });
    return byProject.get(slug);
  };
  for (const t of threads) {
    project(t.project).chat = {
      title: cut(t.chosen?.title, 120),
      candidates: t.candidates,
      runnerUp: t.runnerUp ? { title: cut(t.runnerUp.title, 120), lastHumanAt: t.runnerUp.lastHumanAt } : null,
      lastHumanAt: t.chosen?.lastHumanAt ?? null,
      why: "the conversation with the most recent message typed by a person",
    };
  }
  for (const p of chats) {
    if (p.disposition !== "sorted") continue;
    for (const t of p.topics) {
      project(t.project).topics.push({
        id: t.id,
        title: t.title,
        status: t.status,
        doneKind: t.doneKind,
        humanMessages: t.humanMessages,
        backgroundMessages: t.backgroundMessages,
        attachedWork: t.work.length,
        requests: t.requestIds.length,
        fromConversation: cut(p.title, 120),
        whereItStood: cut(t.whereItStood),
        startedAt: t.startedAt,
      });
    }
    if (p.topics.length) for (const slug of new Set(p.topics.map((t) => t.project))) project(slug).sourceConversations.push(cut(p.title, 120));
  }
  for (const p of others) {
    if (p.disposition !== "attached" || !p.topicProject) continue;
    const b = project(p.topicProject);
    b.attachedWork++;
    if (p.windowed) b.hiddenRows++;
  }
  for (const p of others) {
    if (p.disposition !== "staysWithRoutine" || !p.project) continue;
    const b = project(p.project);
    b.routineRuns++;
    if (p.windowed) b.hiddenRows++;
  }
  const projects = [...byProject.values()]
    .map((b) => ({ ...b, topics: b.topics.sort((x, y) => x.startedAt - y.startedAt || (x.id < y.id ? -1 : 1)), sourceConversations: [...new Set(b.sourceConversations)].sort(), topicCount: b.topics.length, activeOnDayOne: activeCounts(b.topics) }))
    .sort((a, b) => (a.project < b.project ? -1 : 1));

  const topics = projects.flatMap((p) => p.topics);
  const leftAsIs = all.filter((p) => p.disposition === "leftAsIs").map((p) => ({ title: cut(p.title, 120), kind: p.kind, reason: p.reason })).sort((a, b) => (a.reason + a.title < b.reason + b.title ? -1 : 1));
  const unattached = others.filter((p) => p.disposition === "unattached").map((p) => ({ title: cut(p.title, 120), kind: p.kind, reason: p.reason })).sort((a, b) => (a.reason + a.title < b.reason + b.title ? -1 : 1));
  // A conversation that needs the model and has no answer yet waits (it has no plan, its old rows stay as they are). One that waited out
  // WAITING_GIVE_UP_MS became one closed "Earlier in …" topic (`gaveUp`).
  const waiting = units
    .filter((u) => u.state === "waiting")
    .map((u) => ({ title: cut(u.plan?.title, 120), reason: u.plan?.waiting?.reason ?? u.error ?? "", attempts: u.plan?.waiting?.attempts ?? 0, since: u.plan?.waiting?.firstWaitAt ?? null }))
    .sort((a, b) => (a.title < b.title ? -1 : 1));
  const gaveUp = chats.filter((p) => p.model?.gaveUp).map((p) => ({ title: cut(p.title, 120) })).sort((a, b) => (a.title < b.title ? -1 : 1));
  // A topic made from a request's group by the records alone, not placed by a model: none may exist (the placement of a conversation of Manta's own
  // that spans projects is by project, marked `byRecords`, and is not counted).
  const perRequestTopics = chats.filter((p) => !p.byRecords).reduce((n, p) => n + (p.topics ?? []).filter((t) => t.kind === "group" || t.kind === "rest").length, 0);
  const background = chats.reduce((o, p) => {
    for (const [k, n] of Object.entries(p.background?.byReason ?? {})) o[k] = (o[k] ?? 0) + n;
    return o;
  }, {});
  const backgroundTotal = sum(chats.map((p) => p.background?.count ?? 0));
  const modelCalls = sum(chats.map((p) => p.model?.calls ?? 0));
  const modelIn = sum(chats.map((p) => p.model?.inTokens ?? 0));
  const modelOut = sum(chats.map((p) => p.model?.outTokens ?? 0));
  const fresh = (k) => sum(units.map((u) => u.plan?.model?.fresh?.[k] ?? 0));

  return {
    v: 1,
    plan: {
      plannerVersion: PLANNER_VERSION,
      projects,
      totals: {
        units: units.length - threads.length,
        waiting: waiting.length,
        perRequestTopics,
        byDisposition: sortKeys({ ...countBy(all.map((p) => p.disposition)), ...(waiting.length ? { waiting: waiting.length } : {}) }),
        byKind: sortKeys(countBy(all.map((p) => p.kind))),
        topics: topics.length,
        topicsByStatus: sortKeys(countBy(topics.map((t) => t.status))),
        projectChats: threads.length,
        humanMessagesInTopics: sum(topics.map((t) => t.humanMessages)),
        backgroundMessages: backgroundTotal,
        backgroundByReason: sortKeys(background),
        outOfScopeSessions: Math.max(0, (context.totals?.sessions ?? 0) - (context.present?.length ?? 0)),
        modelCallsBehindPlans: modelCalls,
        modelTokensInBehindPlans: modelIn,
        modelTokensOutBehindPlans: modelOut,
      },
      leftAsIs,
      unattached,
      waiting,
      gaveUp,
      failures: failed.map((u) => ({ unit: u.unitKey.slice(0, 12), error: u.error })).sort((a, b) => (a.unit < b.unit ? -1 : 1)),
    },
    run: {
      runId: run.runId,
      version: run.version,
      startedAt: run.startedAt,
      finishedAt,
      durationMs: finishedAt - run.startedAt,
      modelCalls: fresh("calls"),
      modelTokensIn: fresh("inTokens"),
      modelTokensOut: fresh("outTokens"),
      caps: caps ?? null,
      overLimit: overLimit ?? null,
    },
  };
}

const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : "—");

/** The report as Markdown. */
export function reportMarkdown(report) {
  const p = report?.plan;
  if (!p) return "# Sorting report\n\nNo plan.\n";
  const r = report.run;
  const L = [];
  L.push("# Sorting report", "", `The plan of one run (what it applies is in the topic store). Planner version ${p.plannerVersion}. Run ${r.runId}, ${iso(r.startedAt)} → ${iso(r.finishedAt)} (${Math.round(r.durationMs / 1000)} s).`, "");
  const t = p.totals;
  L.push("## Totals", "");
  L.push(`- Units: ${t.units} (${Object.entries(t.byDisposition).map(([k, n]) => `${n} ${k}`).join(", ") || "none"})`);
  L.push(`- By kind: ${Object.entries(t.byKind).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`);
  L.push(`- Topics: ${t.topics} (${Object.entries(t.topicsByStatus).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}) over ${t.projectChats} project chat(s)`);
  L.push(`- Messages typed by a person, in topics: ${t.humanMessagesInTopics}; background messages kept out: ${t.backgroundMessages}${t.backgroundMessages ? ` (${Object.entries(t.backgroundByReason).map(([k, n]) => `${n} ${k}`).join(", ")})` : ""}`);
  L.push(`- Sessions left out of scope (counted only): ${t.outOfScopeSessions}`);
  L.push(`- Model calls behind these plans: ${t.modelCallsBehindPlans} (about ${t.modelTokensInBehindPlans} tokens in, ${t.modelTokensOutBehindPlans} out); made by this run: ${r.modelCalls} (about ${r.modelTokensIn} in, ${r.modelTokensOut} out)`);
  L.push(`- Waiting for the model: ${t.waiting}; planned by the records alone: ${t.perRequestTopics}`);
  if (r.overLimit) L.push(`- Model calls that went ahead over a background-limit refusal: ${r.overLimit.total} (${Object.entries(r.overLimit.byReason).map(([k, n]) => `${k}: ${n}`).join(", ")})`);
  L.push(`- Failures: ${p.failures.length}`, "");
  for (const proj of p.projects) {
    L.push(`## ${proj.project}`, "");
    L.push(proj.chat ? `Project chat: "${proj.chat.title}" — ${proj.chat.why} (${proj.chat.candidates} candidate(s), last message ${iso(proj.chat.lastHumanAt)}).${proj.chat.runnerUp ? ` Runner-up: "${proj.chat.runnerUp.title}" (${iso(proj.chat.runnerUp.lastHumanAt)}).` : ""}` : "Project chat: none yet (no conversation in the project's own folder; the first send would create it).");
    L.push(`Active on day one: ${proj.activeOnDayOne.total} (waiting ${proj.activeOnDayOne.waiting}, in progress ${proj.activeOnDayOne.inProgress}, open ${proj.activeOnDayOne.open}).`);
    L.push(`Topics: ${proj.topicCount}. Agent work attached: ${proj.attachedWork}. Routine runs staying with their routine: ${proj.routineRuns}. Sidebar rows these hide (windowed agent work and routine runs): ${proj.hiddenRows}. Source conversations: ${proj.sourceConversations.length}.`, "");
    for (const tp of proj.topics) L.push(`- ${tp.title} — ${tp.status}${tp.doneKind ? ` (${tp.doneKind})` : ""}; ${tp.humanMessages} message(s) typed by a person, ${tp.backgroundMessages} background, ${tp.attachedWork} agent run(s), ${tp.requests} request(s). ${tp.whereItStood ? `Where it stood: ${tp.whereItStood}` : ""}`.trimEnd());
    L.push("");
  }
  if (p.leftAsIs.length) L.push("## Left as they are", "", ...p.leftAsIs.map((x) => `- ${x.title || "(no title)"} — ${x.kind}: ${x.reason}`), "");
  if (p.unattached.length) L.push("## Agent work with no topic", "", ...p.unattached.map((x) => `- ${x.title || "(no title)"} — ${x.kind}: ${x.reason}`), "");
  if (p.waiting.length) L.push("## Waiting for the model (their old rows stay as they are)", "", ...p.waiting.map((x) => `- ${x.title || "(no title)"} — ${x.reason}; tried ${x.attempts} time(s), waiting since ${iso(x.since)}`), "");
  if (p.gaveUp.length) L.push("## One closed topic after waiting 7 days", "", ...p.gaveUp.map((x) => `- ${x.title || "(no title)"}`), "");
  if (p.failures.length) L.push("## Failures", "", ...p.failures.map((x) => `- unit ${x.unit}: ${x.error}`), "");
  return `${L.join("\n")}\n`;
}
