// The "agents" demo fixture state (docs/screens/agents, docs/screens/fleet): the agent pages' own data — the agents on the box, what needs the
// user, the Fleet page's tasks (and the older fleet grid the profile still reads), one agent's profile and history — served only in that state so no other baseline moves. Timestamps
// that a page prints as ages are relative to "now"; the ones it prints as dates are fixed, and the recap has no earlier visit,
// so a capture reads the same whenever it is taken.

import { nowMs } from "../clock.js";
import { auditNeeds, auditTasks } from "../agents/fleetAudit.fixture.mjs";
import type { AgentChange, AgentConversation, AgentFleet, AgentResearchLine, AgentInfo, AgentProfile, FleetEnded, FleetProject, FleetTask, FleetTasks, NeedsYou, ProjectSummaryRefreshResult, TaskQuestion } from "../../shared/types.js";

const HOUR = 3_600_000;
const MIN = 60_000;
const at = (d: number, h = 12): number => Date.UTC(2025, 9, d, h);

const agent = (slug: string, name: string, color: string, over: Partial<AgentInfo> = {}): AgentInfo => ({
  slug,
  name,
  description: `${name}.`,
  isolation: "none",
  model: null,
  color,
  builtIn: false,
  role: "specialist",
  useWhen: null,
  notFor: null,
  notice: null,
  seats: [],
  ...over,
});

const asConversation = (id: string, slug: string, title: string, ageMs: number, projects: Array<[string, string]>, line: string, now: number, over: Partial<AgentConversation> = {}): AgentConversation => ({
  id,
  slug,
  title,
  createdAt: now - ageMs - HOUR,
  updatedAt: now - ageMs,
  parts: 1,
  earlierIds: [],
  projects: projects.map(([slug2, name]) => ({ slug: slug2, name })),
  line,
  ...over,
});

/**
 * The agents' conversations (docs/screens/agents/conversations-combined-v2.html): five with Manta (one continued after a handoff, one in
 * two projects, two that only talked), three with Dev, one with SEO. Served only with `&conversations`, so the committed agents-*
 * baselines (whose sidebar would otherwise gain a row) don't move; without it the channel reads as "an older box".
 */
export const demoConversations = (now: number): AgentConversation[] => [
  asConversation("ses_demo_m1", "manta", "Rethinking agent conversations", 3 * MIN, [["manta-0a1b2c3d4e", "Manta"]], "I’ve asked Product Designer for a v2 of the mockup.", now),
  asConversation("ses_demo_m2", "manta", "LLM orchestration layer architecture", 2 * HOUR, [], "The layer owns retries; adapters report typed failures.", now, { parts: 2, earlierIds: ["ses_demo_m2_old"] }),
  asConversation("ses_demo_m3", "manta", "Fix CI cache misses", 5 * HOUR, [["ronda-1b2c3d4e5f", "Ronda"], ["manta-0a1b2c3d4e", "Manta"]], "Handed to Dev in both projects; Manta merged, Ronda in review.", now),
  asConversation("ses_demo_m4", "manta", "Bookface agent source location", 26 * HOUR, [], "The source lives in the shared tools folder, not in the agent.", now),
  asConversation("ses_demo_m5", "manta", "Release notes for 0.0.41", 4 * 24 * HOUR, [["manta-0a1b2c3d4e", "Manta"]], "Draft is in CHANGELOG.md.", now),
  asConversation("ses_demo_d1", "dev", "Fix the flaky upload test", 5 * MIN, [["ronda-1b2c3d4e5f", "Ronda"]], "The upload test also fails on main. Fix it there too?", now),
  asConversation("ses_demo_d2", "dev", "Explain the session graph", 3 * 24 * HOUR, [], "Nesting comes only from task records, parent ids and explicit links.", now),
  asConversation("ses_demo_d3", "dev", "Speed up search results", 4 * 24 * HOUR, [["ronda-1b2c3d4e5f", "Ronda"]], "Added an index; search is 6× faster.", now),
  asConversation("ses_demo_s1", "seo", "Sitemap audit for the marketing site", 6 * HOUR, [["manta-0a1b2c3d4e", "Manta"]], "Found 14 pages missing from the sitemap.", now),
];

export const demoAgentList: AgentInfo[] = [
  agent("manta", "Manta", "oklch(60% 0.15 285)", { role: "lead", builtIn: true, description: "Leads every chat and hands work to the other agents." }),
  agent("dev", "Dev", "oklch(62% 0.14 250)", { builtIn: true, isolation: "worktree", description: "Writes and fixes code on its own branch.", seats: ["manta-0a1b2c3d4e", "ronda-1b2c3d4e5f"] }),
  agent("seo", "SEO", "oklch(62% 0.14 160)", {
    description: "Technical SEO and visibility in AI search (ChatGPT, Perplexity, AI Overviews) for marketing sites: audits, structured data, internal links, content briefs. Measures visibility over many runs, never a single \"rank\".",
    useWhen: "A page's ranking, markup or AI-search visibility is the question",
    notFor: "Rewriting brand copy, buying links, touching app code",
    seats: ["manta-0a1b2c3d4e", "ronda-1b2c3d4e5f"],
  }),
  agent("design", "Design", "oklch(66% 0.14 25)", { seats: ["manta-0a1b2c3d4e"] }),
  agent("sales", "Sales", "oklch(64% 0.13 60)", { seats: ["tenanture-2c3d4e5f6a", "capo-3d4e5f6a7b"] }),
  agent("architect", "Architect", "oklch(58% 0.12 320)", { role: "architect", builtIn: true, description: "Builds and improves agents as tasks Manta hands it." }),
];

const question = (now: number): TaskQuestion => ({
  id: "tq_demo0000000000a1",
  rootJobId: "job-sales",
  jobId: "job-sales",
  parentSessionID: "ses_demo",
  agentSlug: "sales",
  agentName: "Sales",
  project: "tenanture-2c3d4e5f6a",
  taskName: "Lead research",
  questions: [
    {
      question: "Which segment first for outbound: landlords with under 10 units, or property managers?",
      options: [
        { label: "Small landlords (Recommended)", description: "Faster to reach, smaller deals" },
        { label: "Property managers", description: "Slower cycle, bigger accounts" },
      ],
      multiple: false,
    },
  ],
  state: "open",
  askedAt: now - 3 * HOUR,
  answeredAt: null,
  answer: null,
  delivery: null,
  delivering: null,
  error: null,
});

const NEW_AGENT_MD = "---\nname: Pricing CTA Copy\ndescription: Writes and tests the call-to-action text on the pricing page.\nisolation: none\n---\nRewrite the pricing page's call-to-action text. Never change prices or layout.";

const SEO_HEAD = "---\nname: SEO\ndescription: Technical SEO and visibility in AI search for marketing sites.\nisolation: none\n---\n";
const seoMd = (...rules: string[]): string => `${SEO_HEAD}${rules.map((r) => `- ${r}`).join("\n")}\n`;
const SEO_RULES = {
  audit: "Audit one page type at a time and list every finding with its URL.",
  hreflang: "Check hreflang pairs on every localised page.",
  redirects: "Ask before changing redirects.",
  crawl: "Read how each AI crawler fetches pages before changing robots.txt.",
  gptbot: "Block GPTBot in robots.txt on staging only.",
  ccbot: "Block CCBot in robots.txt on every host.",
  llms: "Check that llms.txt is served at the site root and lists the key pages.",
};
/** The instructions the demo profile's Overview draws: three sections, so the Sections index shows. */
const SEO_INSTRUCTIONS = [
  "You are SEO. You audit marketing sites for visibility in AI search and report what you find.",
  "",
  "## How you work",
  "",
  `- ${SEO_RULES.audit}`,
  `- ${SEO_RULES.hreflang}`,
  `- ${SEO_RULES.crawl}`,
  "",
  "## Before you change anything",
  "",
  `- **${SEO_RULES.redirects}**`,
  "- Say what you would change and why, with the page it affects.",
  "",
  "## What you never do",
  "",
  "- Publish, buy links or rewrite brand copy.",
  "- Present a single \"rank\" as a measurement: visibility is measured over many runs.",
  "",
].join("\n");

const SEO_V1 = seoMd(SEO_RULES.audit, SEO_RULES.hreflang);
const SEO_V2 = seoMd(SEO_RULES.audit, SEO_RULES.hreflang, SEO_RULES.redirects);
const SEO_V3 = seoMd(SEO_RULES.audit, SEO_RULES.hreflang, SEO_RULES.redirects, SEO_RULES.crawl, SEO_RULES.gptbot, SEO_RULES.ccbot);
const SEO_V4 = seoMd(SEO_RULES.audit, SEO_RULES.hreflang, SEO_RULES.redirects, SEO_RULES.crawl, SEO_RULES.llms);
const SEO_NO_HREFLANG = seoMd(SEO_RULES.audit); // what the undone change would have made

const change = (over: Partial<AgentChange>): AgentChange => ({
  id: "chg_demo",
  kind: "update",
  slug: "seo",
  agentName: "SEO",
  sessionID: "ses_demo",
  messageID: "msg_demo",
  callID: "call_demo",
  state: "applied",
  needsClick: false,
  reason: null,
  before: null,
  after: NEW_AGENT_MD,
  createdAt: at(12),
  decidedAt: at(12),
  error: null,
  origin: { kind: "job", jobId: "job-arch", rootJobId: "job-arch", attempt: 1 },
  mode: "build",
  releasedAt: at(12),
  decidedBy: "auto",
  summary: null,
  evidence: [],
  admission: [],
  ...over,
});

export function demoNeedsYou(now: number): NeedsYou {
  const pending = change({
    id: "chg_pricing",
    kind: "create",
    slug: "pricing-cta-copy",
    agentName: "Pricing CTA Copy",
    state: "pending",
    needsClick: true,
    reason: "plan",
    createdAt: now - 20 * MIN,
    decidedAt: null,
    decidedBy: null,
    summary: "A dedicated agent for the pricing-page CTA text.",
  });
  return {
    questions: [question(now)],
    changes: [pending],
    changeProjects: { chg_pricing: "manta-0a1b2c3d4e" },
    reviews: [
      {
        jobId: "job-dev",
        agentSlug: "dev",
        project: "capo-3d4e5f6a7b",
        name: "Test transcript exports with real audio",
        finishedAt: now - 2 * HOUR,
        filesChanged: 1,
        branch: null,
        resultText: "It ran out of time while transcribing the sample audio.",
        reason: "Needs a decision",
        endedBlocked: true,
      },
    ],
    count: 3,
  };
}

/** The Fleet page's read: tasks in progress (one paused by the user) and what ended today, across three projects. */
export function demoFleetTasks(now: number): FleetTasks {
  const run = (over: Partial<FleetTask> & Pick<FleetTask, "jobId" | "title" | "agentSlug" | "project" | "projectName">): FleetTask => ({
    rootJobId: over.jobId,
    startedAt: now - 20 * MIN,
    branch: null,
    askedBy: { by: "you" },
    status: "in-progress",
    pausedAt: null,
    ...over,
  });
  const end = (over: Partial<FleetEnded> & Pick<FleetEnded, "jobId" | "title" | "agentSlug" | "outcome" | "sentence">): FleetEnded => ({
    rootJobId: over.jobId,
    project: "manta-0a1b2c3d4e",
    projectName: "Manta",
    startedAt: now - 3 * HOUR,
    branch: null,
    askedBy: { by: "you" },
    endedAt: now - HOUR,
    facts: "No files changed",
    ...over,
  });
  return {
    asOf: now,
    running: [
      run({ jobId: "job-dev1", title: "Let Manta hand work to agents more than once per request", agentSlug: "dev", project: "manta-0a1b2c3d4e", projectName: "Manta", askedBy: { by: "manta", sessionId: null }, branch: "agent/dev/handoff-limit", oneLiner: "Removing the one-handoff cap and running the delegate tests", subs: [{ key: "sub-1", title: "Audit the handoff wording", status: "in-progress", jobId: "job-sub1", agentSlug: "seo" }, { key: "sub-2", title: "Check the cap in the tool description", status: "finished", jobId: "job-sub2", agentSlug: "dev" }] }),
      run({ jobId: "job-seo1", title: "Pricing + vs-* audit", agentSlug: "seo", project: "manta-0a1b2c3d4e", projectName: "Manta", oneLiner: "Comparing the vs-* pages with the pricing page" }),
      run({ jobId: "job-sal1", title: "Lead research", agentSlug: "sales", project: "tenanture-2c3d4e5f6a", projectName: "Tenanture", oneLiner: "Reading the last ten replies from property managers" }),
      run({ jobId: "job-dev3", title: "Add speaker names to transcript exports", agentSlug: "dev", project: "capo-3d4e5f6a7b", projectName: "Capo", status: "paused-by-you", pausedAt: now - 3 * HOUR }),
    ],
    ended: [
      end({ jobId: "job-end1", title: "Give skill trials more disk space", agentSlug: "dev", outcome: "done", sentence: "Its changes are in the project.", endedAt: now - 40 * MIN, branch: "agent/dev/trial-volume", facts: "6 files changed · branch agent/dev/trial-volume (in the project)" }),
      end({ jobId: "job-end2", title: "Write the release notes for the next update", agentSlug: "dev", outcome: "didnt-finish", sentence: "It ran out of time.", endedAt: now - HOUR, facts: "Hit its time limit · No files changed" }),
      end({ jobId: "job-end3", title: "Refresh the notes on supervising several agents", agentSlug: "architect", outcome: "interrupted", sentence: "It was cut off when the box restarted.", endedAt: now - 2 * HOUR, facts: "Failed: interrupted" }),
      end({ jobId: "job-end4", title: "Review the pricing page wording", agentSlug: "design", outcome: "stopped", sentence: "You stopped it. What it had done so far is kept.", endedAt: now - 3 * HOUR, facts: "Stopped by you" }),
    ],
    cap: 10,
    full: false,
  };
}

export function demoFleet(now: number): AgentFleet {
  const cell = (jobId: string, title: string, state: "working" | "needs-you" | "done" | "failed" | "idle", detail: string) => ({ jobId, title, at: now, state, detail });
  return {
    asOf: now,
    projects: [
      { slug: "manta-0a1b2c3d4e", name: "Manta" },
      { slug: "ronda-1b2c3d4e5f", name: "Ronda" },
      { slug: "tenanture-2c3d4e5f6a", name: "Tenanture" },
      { slug: "capo-3d4e5f6a7b", name: "Capo" },
    ],
    rows: [
      { slug: "dev", name: "Dev", color: "oklch(62% 0.14 250)", seats: [], tasksThisWeek: 14, cells: { "manta-0a1b2c3d4e": cell("job-dev1", "Explorer: 0-byte file crash", "working", "6m"), "ronda-1b2c3d4e5f": cell("job-dev2", "Editor undo stack", "done", "5 files changed"), "tenanture-2c3d4e5f6a": null, "capo-3d4e5f6a7b": cell("", "Idle", "idle", "last task 3d ago") } },
      { slug: "seo", name: "SEO", color: "oklch(62% 0.14 160)", seats: [], tasksThisWeek: 7, cells: { "manta-0a1b2c3d4e": cell("job-seo1", "Pricing + vs-* audit", "working", "4/7 · 1 question"), "ronda-1b2c3d4e5f": cell("job-seo2", "Weekly audit", "done", "11 issues"), "tenanture-2c3d4e5f6a": cell("", "Idle", "idle", "weekly audit Mon"), "capo-3d4e5f6a7b": null } },
      { slug: "design", name: "Design", color: "oklch(66% 0.14 25)", seats: [], tasksThisWeek: 4, cells: { "manta-0a1b2c3d4e": cell("job-des1", "Hero redesign", "needs-you", "Needs a decision"), "ronda-1b2c3d4e5f": null, "tenanture-2c3d4e5f6a": null, "capo-3d4e5f6a7b": null } },
      { slug: "sales", name: "Sales", color: "oklch(64% 0.13 60)", seats: [], tasksThisWeek: 11, cells: { "manta-0a1b2c3d4e": null, "ronda-1b2c3d4e5f": null, "tenanture-2c3d4e5f6a": cell("job-sal1", "Lead research", "working", "1 question"), "capo-3d4e5f6a7b": cell("job-sal2", "Sequence follow-ups", "failed", "Gmail token") } },
    ],
    week: { tasks: 36 },
    recap: {
      since: null,
      lines: ["Manta handed 9 requests to agents", "Dev finished 3 tasks Manta handed off", "SEO finished 1 task in Ronda", "Sales failed 1 task", "2 branches from Manta-handed tasks still unmerged"],
    },
  };
}

const memoryOf = (projectName: string) => [
  { label: "SEO know-how", access: "read" as const, note: "changed only through change cards" },
  { label: "Research library", access: "read" as const, note: "shared by all agents" },
  { label: `${projectName} memory`, access: "read-write" as const, note: `shared with other agents in ${projectName}` },
  { label: "Other projects' memory", access: "none" as const, note: "only if they share" },
];

/**
 * The Research tab's sources line (research layer US5): what every agent on the box searches, and the library's size. Served only on
 * `?demo&desktop&state=agents&researchLine`, so the committed agents-* baselines (which draw the Research tab) don't move.
 */
export const demoResearchLine: AgentResearchLine = {
  sources: [
    { id: "bookface", name: "Bookface (YC) search", private: true },
    { id: "bookface-posts", name: "Bookface posts", private: true },
    { id: "web", name: "Web search", private: false },
    { id: "github", name: "GitHub", private: false },
    { id: "packages", name: "Packages (deps.dev)", private: false },
    { id: "stackoverflow", name: "Stack Overflow", private: false },
    { id: "hn", name: "Hacker News", private: false },
    { id: "reddit", name: "Reddit", private: false },
    { id: "arxiv", name: "arXiv", private: false },
    { id: "x", name: "X", private: false },
  ],
  library: { entries: 214, savedByAgent: 12 },
};

export function demoProfile(slug: string, withResearchLine = false): AgentProfile {
  const info = demoAgentList.find((a) => a.slug === slug) ?? demoAgentList[2];
  return {
    info,
    seats: [
      { project: "manta-0a1b2c3d4e", projectName: "Manta", brief: "Audit the marketing site and the vs-* comparison pages.", addedAt: at(1), addedBy: "user", notes: 23, memory: memoryOf("Manta") },
      { project: "ronda-1b2c3d4e5f", projectName: "Ronda", brief: "Weekly audit of the public pages.", addedAt: at(8), addedBy: "mention", notes: 41, memory: memoryOf("Ronda") },
    ],
    lastChangedAt: at(12),
    builtBy: "architect",
    refresh: { enabled: true, routineId: "rt_demo", day: 12 },
    instructions: SEO_INSTRUCTIONS,
    ...(withResearchLine ? { researchLine: demoResearchLine } : {}),
    research: [
      {
        id: "r1",
        topic: "Technical SEO for AI search",
        sourceCount: 5,
        ageDays: 3,
        status: "fresh",
        thin: false,
        usedBy: ["Conversion"],
        sources: [
          { label: "developers.google.com", url: "https://developers.google.com/search/docs/appearance/ai-features" },
          { label: "openai.com", url: "https://openai.com/index/chatgpt-search-for-publishers" },
          { label: "docs.perplexity.ai", url: "https://docs.perplexity.ai/guides/bots" },
          { label: "ahrefs.com", url: "https://ahrefs.com/blog/ai-overviews" },
          { label: "searchengineland.com", url: "https://searchengineland.com/ranking-in-ai-overviews" },
        ],
      },
      {
        id: "r2",
        topic: "Structured data for product pages",
        sourceCount: 4,
        ageDays: 12,
        status: "fresh",
        thin: false,
        sources: [
          { label: "developers.google.com", url: "https://developers.google.com/search/docs/appearance/structured-data/product" },
          { label: "schema.org", url: "https://schema.org/Product" },
          { label: "web.dev", url: "https://web.dev/articles/structured-data" },
          { label: "moz.com", url: "https://moz.com/learn/seo/schema-structured-data" },
        ],
      },
      {
        id: "r3",
        topic: "AI crawler access rules",
        sourceCount: 4,
        ageDays: 41,
        status: "stale",
        thin: false,
        usedBy: ["Security"],
        sources: [
          { label: "platform.openai.com", url: "https://platform.openai.com/docs/bots" },
          { label: "developers.google.com", url: "https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers" },
          { label: "darkvisitors.com", url: "https://darkvisitors.com/agents" },
          { label: "cloudflare.com", url: "https://blog.cloudflare.com/ai-crawler-report" },
        ],
      },
      {
        id: "r4",
        topic: "llms.txt adoption",
        sourceCount: 2,
        ageDays: 6,
        status: "fresh",
        thin: true,
        privateSources: 1,
        sources: [
          { label: "llmstxt.org", url: "https://llmstxt.org" },
          { label: "github.com", url: "https://github.com/thedaviddias/llms-txt-hub" },
        ],
      },
    ],
  };
}

export function demoHistory(now: number): AgentChange[] {
  return [
    change({
      id: "chg_pending",
      state: "pending",
      needsClick: true,
      reason: "ask",
      before: SEO_V3,
      after: SEO_V4,
      createdAt: now - 12 * MIN,
      decidedAt: null,
      decidedBy: null,
      summary: "Adds an llms.txt check and drops 2 crawler rules that no longer hold.",
      evidence: [
        { claim: "GPTBot and CCBot rules in robots.txt no longer match how the crawlers identify themselves.", quote: null, url: "https://example.com/ai-crawler-access-rules", private: false },
        { claim: "AI search engines look for llms.txt at the site root.", quote: null, url: "https://example.com/llms-txt", private: false },
      ],
    }),
    change({ id: "chg_3", before: SEO_V2, after: SEO_V3, createdAt: at(12), decidedAt: at(12), summary: "Added rules for how AI search engines read pages." }),
    change({ id: "chg_2", before: SEO_V1, after: SEO_V2, origin: { kind: "chat" }, decidedBy: "click", createdAt: at(3), decidedAt: at(3), summary: "Asks before changing redirects." }),
    change({ id: "chg_undone", before: SEO_V1, after: SEO_NO_HREFLANG, state: "undone", decidedBy: "click", createdAt: at(2), decidedAt: at(2), summary: "Dropped the hreflang check." }),
    change({ id: "chg_1", kind: "create", before: null, after: SEO_V1, createdAt: at(1), decidedAt: at(1), summary: "Created @seo." }),
  ];
}


// ---- Fleet → Projects overview (docs/screens/fleet/projects-overview.html): `?demo&state=agents&scenario=busy|waiting|quiet` ----
// The plain `agents` state keeps the older rows view (its visual baseline is v10); a `scenario` switches Fleet to the Projects overview's data.
export type ProjectsScenario = "busy" | "waiting" | "quiet" | "audit";
export function demoProjectsScenario(): ProjectsScenario | null {
  if (typeof window === "undefined") return null;
  const v = new URLSearchParams(window.location.search).get("scenario");
  return v === "busy" || v === "waiting" || v === "quiet" || v === "audit" ? v : null;
}

const MANTA = { project: "manta-0a1b2c3d4e", projectName: "Manta" };
const RONDA = { project: "ronda-1b2c3d4e5f", projectName: "Ronda" };
const TENANTURE = { project: "tenanture-2c3d4e5f6a", projectName: "Tenanture" };
const CAPO = { project: "capo-3d4e5f6a7b", projectName: "Capo" };
const LEASEBOT = { project: "leasebot-4e5f6a7b8c", projectName: "Leasebot" };

/**
 * `&refresh[=<ms>|fail]` turns the Projects page's refresh icon on in the demo (opt-in so the committed Projects baselines don't move):
 * a press "writes" for <ms> (default 1500; a very large number holds the writing state for a capture), `fail` answers with a reason.
 */
function demoRefreshMode(): { ms: number; fail: boolean } | null {
  if (typeof window === "undefined") return null;
  const v = new URLSearchParams(window.location.search).get("refresh");
  if (v === null) return null;
  if (v === "fail") return { ms: 800, fail: true };
  const ms = Number(v);
  return { ms: Number.isFinite(ms) && ms > 0 ? ms : 1500, fail: false };
}

export function demoProjectsTasks(now: number, scenario: ProjectsScenario): FleetTasks {
  // the synthetic acceptance box (docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md §8): invented names, shared with the audit tests and captures
  if (scenario === "audit") return auditTasks(now);
  const base = demoFleetTasks(now);
  const run = (over: Partial<FleetTask> & Pick<FleetTask, "jobId" | "title" | "agentSlug" | "project" | "projectName">): FleetTask => ({
    rootJobId: over.jobId,
    kind: "task",
    startedAt: now - 20 * MIN,
    branch: null,
    askedBy: { by: "you" },
    status: "in-progress",
    pausedAt: null,
    ...over,
  });
  // what the writer stores (spec §13.1): a title, a short summary and 3–5 bullets
  const stored = (title: string, short: string, details: string[], minutes: number, phrases: Record<string, string> = {}) => ({ state: "ready" as const, text: short, title, short, details, writtenAt: now - minutes * MIN, phrases });
  const summaries = {
    manta: stored(
      "Two agent features finished; the next one is nearly done",
      "Agents can already start their own work from a chat. Handing several jobs to agents at once is nearly done.",
      [
        "Finished: agents starting work from their own chat, and choosing the AI model for each job.",
        "Handing several jobs to agents at once is nearly done; the last checks are running now.",
        "A simpler agent profile page is being drawn, about halfway.",
        "A phone-app crash on reopening is being looked into.",
        "A weekly dependency check runs on Friday at 9:00; its last run found nothing urgent.",
      ],
      12,
      { "job-p1": "Letting agents take on several jobs at once", "job-p2": "Fixing a phone-app crash on reopen", "job-p3": "A simpler agent profile page" },
    ),
    tenanture: stored(
      "Spring campaign research under way; one question open",
      "Lead research for the spring campaign is running. Work carries on with the recommended choice if nobody answers.",
      ["Open question: landlords with under 10 units first, or property managers? Work carries on.", "The winter campaign research finished yesterday and its report is in the chat that asked.", "Nothing else is planned or scheduled for this project."],
      6,
      { "job-p4": "Researching leads for the spring campaign" },
    ),
    capo: stored(
      "Speaker names done; audio check waits on you",
      "Transcripts export with speaker names now. The check on real recordings ran out of time.",
      [
        "Decision waiting: give the audio check more time, or drop it?",
        "Speaker names now appear in every transcript export.",
        "Nobody is working on this project until you decide.",
        "An export to Word documents is next, once the audio check is settled.",
      ],
      120,
    ),
    leasebot: stored(
      "A weekly dependency check runs on Friday",
      "Nothing is being worked on right now. The weekly check is set for Friday at 9:00.",
      ["The last check found two packages that are out of date; neither is urgent.", "A reminder to review the lease template is set for tomorrow at 17:00."],
      9,
    ),
  };
  const projects: FleetProject[] = [
    { slug: MANTA.project, name: "Manta", summary: scenario === "quiet" ? null : summaries.manta, lastEnded: { title: "Give skill trials more disk space", sentence: "Its changes are in the project.", endedAt: now - 40 * MIN }, activeWithin7d: true },
    { slug: TENANTURE.project, name: "Tenanture", summary: scenario === "busy" ? summaries.tenanture : null, lastEnded: { title: "Lead research for the winter campaign", sentence: "Its report is in the chat that asked.", endedAt: now - 30 * HOUR }, activeWithin7d: true },
    { slug: CAPO.project, name: "Capo", summary: scenario === "waiting" ? summaries.capo : null, lastEnded: { title: "Test transcript exports with real audio", sentence: "It stopped to ask for a decision.", endedAt: now - 2 * HOUR, endedOnDecision: true }, activeWithin7d: true },
    { slug: RONDA.project, name: "Ronda", summary: null, lastEnded: { title: "Review the pricing page wording", sentence: "Its report is in the chat that asked.", endedAt: now - 8 * HOUR }, activeWithin7d: true },
    // nothing running or recent, but a routine and a scheduled task are set: Quiet, with the written title (spec §13.4)
    { slug: LEASEBOT.project, name: "Leasebot", summary: summaries.leasebot, lastEnded: null, activeWithin7d: false, scheduled: true },
  ];
  const manta = [
    run({ jobId: "job-p1", title: "Let Manta hand work to agents more than once per request", agentSlug: "dev", ...MANTA, startedAt: now - 18 * MIN }),
    run({ jobId: "job-p2", title: "Fix the crash when the iOS app returns from the background", agentSlug: "dev", ...MANTA, startedAt: now - 9 * MIN }),
    run({ jobId: "job-p3", title: "Mock up a simpler agent profile page", agentSlug: "design", ...MANTA, startedAt: now - 22 * MIN }),
  ];
  const tenanture = [run({ jobId: "job-p4", title: "Lead research", agentSlug: "sales", ...TENANTURE, startedAt: now - 34 * MIN })];
  const pausedRonda = run({ jobId: "job-p5", title: "Split trading settings by market", agentSlug: "dev", ...RONDA, status: "paused-by-you", pausedAt: now - 26 * HOUR });
  const running = scenario === "busy" ? [...manta, ...tenanture, pausedRonda] : scenario === "waiting" ? [...manta.slice(0, 2)] : [pausedRonda];
  return {
    ...base,
    running,
    ended: base.ended.slice(0, 2).map((e) => ({ ...e, ...MANTA })),
    projects: scenario === "waiting" || scenario === "busy" ? projects : projects.filter((p) => p.slug !== CAPO.project || scenario === "quiet"),
    ...(demoRefreshMode() ? { summaryRefresh: true } : {}),
  };
}

export function demoProjectsNeeds(now: number, scenario: ProjectsScenario): NeedsYou {
  if (scenario === "audit") return auditNeeds(now);
  const needs = demoNeedsYou(now);
  const asked: TaskQuestion = { ...question(now), project: TENANTURE.project };
  if (scenario === "waiting") return { ...needs, questions: [], changes: [], changeProjects: {}, count: 1 };
  if (scenario === "busy") return { questions: [asked], changes: [], changeProjects: {}, reviews: [], count: 1 };
  return { questions: [], changes: [], changeProjects: {}, reviews: [], count: 0 };
}

const ok = <T>(v: T) => () => Promise.resolve(v);

/** The methods the "agents" state answers; every other agent channel keeps the Proxy fallback (null). */
export const demoAgentsApi = {
  agentsList: ok(demoAgentList),
  agentsNeedsYou: () => {
    const scenario = demoProjectsScenario();
    return Promise.resolve(scenario ? demoProjectsNeeds(nowMs(), scenario) : demoNeedsYou(nowMs()));
  },
  agentsTasks: () => {
    const scenario = demoProjectsScenario();
    return Promise.resolve(scenario ? demoProjectsTasks(nowMs(), scenario) : demoFleetTasks(nowMs()));
  },
  agentsProjectSummaryRefresh: () => {
    const mode = demoRefreshMode();
    return new Promise<ProjectSummaryRefreshResult>((resolve) =>
      setTimeout(() => resolve(mode?.fail ? { ok: false, error: "Couldn’t write a new summary. The model refused: OAuth access token has been revoked." } : { ok: true }), mode?.ms ?? 1500),
    );
  },
  delegateStop: () => Promise.reject(new Error("Not available in the demo.")),
  delegateResume: () => Promise.reject(new Error("Not available in the demo.")),
  agentsFleet: () => Promise.resolve(demoFleet(nowMs())),
  agentsFleetSeen: ok({ ok: true as const }),
  agentsProfile: (input: { slug: string }) => Promise.resolve(demoProfile(input?.slug ?? "seo", typeof window !== "undefined" && new URLSearchParams(window.location.search).has("researchLine"))),
  agentsHistory: () => Promise.resolve(demoHistory(nowMs())),
  agentsProjects: ok([
    { slug: "manta-0a1b2c3d4e", name: "Manta" },
    { slug: "ronda-1b2c3d4e5f", name: "Ronda" },
    { slug: "tenanture-2c3d4e5f6a", name: "Tenanture" },
    { slug: "capo-3d4e5f6a7b", name: "Capo" },
  ]),
  agentsQuestions: ok([]),
  agentsTaskResearch: ok([]),
  agentsChangesForJob: ok([]),
  agentsOpenChat: () => Promise.reject(new Error("Not available in the demo.")),
  agentsOpenProjectChat: () => Promise.reject(new Error("Not available in the demo.")),
  agentsSettingsSet: () => Promise.reject(new Error("Not available in the demo.")),
  agentsClearChat: () => Promise.reject(new Error("Not available in the demo.")),
  agentsChats: ok({}),
  agentsConversations: () => Promise.resolve(typeof window !== "undefined" && new URLSearchParams(window.location.search).has("conversations") ? { conversations: demoConversations(nowMs()) } : null),
  agentsApprovedModels: ok(["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "openai/gpt-6-sol"]),
  agentsQuestionAnswer: () => Promise.reject(new Error("Not available in the demo.")),
  agentsQuestionDismiss: () => Promise.reject(new Error("Not available in the demo.")),
  agentsItemWaitAnswer: () => Promise.reject(new Error("Not available in the demo.")),
  agentsItemWaitDismiss: () => Promise.reject(new Error("Not available in the demo.")),
  agentsTrackerItem: () => Promise.reject(new Error("Not available in the demo.")),
  agentsChangeApply: () => Promise.reject(new Error("Not available in the demo.")),
  agentsChangeDiscard: () => Promise.reject(new Error("Not available in the demo.")),
  agentsChangeUndo: () => Promise.reject(new Error("Not available in the demo.")),
  agentsChangeRestore: () => Promise.reject(new Error("Not available in the demo.")),
  agentsReviewDone: () => Promise.reject(new Error("Not available in the demo.")),
  agentsSeatAdd: () => Promise.reject(new Error("Not available in the demo.")),
  agentsSeatSet: () => Promise.reject(new Error("Not available in the demo.")),
  agentsSeatRemove: () => Promise.reject(new Error("Not available in the demo.")),
  agentsRefreshSet: () => Promise.reject(new Error("Not available in the demo.")),
} as const;
