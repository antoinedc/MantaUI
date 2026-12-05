// ===== Synthetic box for the Fleet acceptance audit (docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md §8) =====
//
// Every name and sentence here is invented; nothing is read from, or copied from, a live box. The SHAPE matches what was measured on the
// box that prompted the redesign: 10 projects with stored summaries, 50 tracked requests over 4 scopes (the personal "Box" scope and
// three projects) with 12 of the 20 newest in the Box scope, and two decisions waiting. `requests` raises the number of historical asks
// (50, or 500 for the "does not scale" check) without changing anything else: the newest 20 keep their shape, the rest are older.
//
// Plain ESM with JSDoc types so the Vitest acceptance test, the demo state and the Playwright capture script (plain node) share ONE fixture.

/** @typedef {import("../requests/contracts").RequestRow} RequestRow */
/** @typedef {import("../../shared/types").FleetTasks} FleetTasks */
/** @typedef {import("../../shared/types").NeedsYou} NeedsYou */

export const AUDIT_NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Slugs of the four request scopes; `box` is the personal pseudo-project. */
export const AUDIT_SCOPES = ["box", "alder", "birch", "cedar"];
/** A phrase that appears only in a request's title or quote: it must never reach the page. */
export const HISTORICAL_MARKER = "Historical ask";
export const AUDIT_DECISIONS = {
  alder: "Should a property manager be able to approve repair quotes?",
  birch: "Should the pricing copy say “billed annually” or “pay yearly”?",
};

const project = (slug, name, summary, over = {}) => ({ slug, name, summary, lastEnded: null, activeWithin7d: true, ...over });

/** @returns {FleetTasks} */
export function auditTasks(now = AUDIT_NOW) {
  const stored = (title, short, details, minutes, phrases = {}) => ({ state: "ready", text: short, title, short, details, writtenAt: now - minutes * MIN, phrases });
  const run = (jobId, title, agentSlug, slug, name, minutes) => ({
    jobId, rootJobId: jobId, kind: "task", title, agentSlug, project: slug, projectName: name, startedAt: now - minutes * MIN, branch: null,
    askedBy: { by: "you" }, status: "in-progress", pausedAt: null,
  });
  return {
    asOf: now,
    running: [
      run("job-a1", "Fixing the booking review", "dev", "alder", "Alder", 18),
      run("job-a2", "Checking quote rules", "seo", "alder", "Alder", 9),
      run("job-c1", "Migrating nightly imports", "sales", "cedar", "Cedar", 12),
    ],
    ended: [],
    cap: 10,
    full: false,
    summaryRefresh: true,
    projects: [
      project("alder", "Alder", stored(
        "Booking review flow is ready on the test target",
        "The booking review screen now shows every status change in order, and managers can confirm or send back a request without leaving the page.",
        ["Branch feat/booking-review-drawer passes 142 unit tests and 18 integration checks.", "One permission check remains open pending your decision on quote approvals."],
        4, { "job-a1": "Fixing the booking review", "job-a2": "Checking quote rules" })),
      project("birch", "Birch", stored(
        "The pricing section is ready to publish",
        "The pricing section now shows all three tiers side by side with a short comparison table underneath. The copy is final except for one phrase about annual billing.",
        ["No agents are currently running on Birch.", "Once the billing phrase is approved, publishing takes under two minutes."],
        2)),
      project("cedar", "Cedar", stored(
        "Nightly imports run twice as fast",
        "The pipeline now loads customer records in parallel batches instead of one long sequence. Output counts match the previous run exactly.",
        ["Dry run processed 48,200 rows in 4m 12s with zero schema mismatches."],
        0, { "job-c1": "Migrating nightly imports" })),
      // idle projects: the Quiet list. "Box" is one of them: it has requests but no work running, so it gets no block.
      project("box", "Box", stored("Personal chats", "Nothing is running here.", [], 300), { lastEnded: null }),
      project("juniper", "Juniper", stored("Release 2.3 shipped", "Release 2.3 went out yesterday.", [], 1500)),
      project("maple", "Maple", stored("Component library audit finished", "The audit is done.", [], 4300)),
      project("elm", "Elm", stored("Webhook retries stabilized", "Retries settled last week.", [], 10_000)),
      project("fir", "Fir", stored("Docs refresh done", "The docs were refreshed.", [], 2000)),
      project("oak", "Oak", stored("Billing export shipped", "The export shipped.", [], 3000)),
      project("pine", "Pine", stored("Search index rebuilt", "The index was rebuilt.", [], 3500)),
    ],
  };
}

/** @returns {NeedsYou} */
export function auditNeeds(now = AUDIT_NOW) {
  const review = (jobId, project, name, agentSlug, minutes) => ({ jobId, agentSlug, project, name, finishedAt: now - minutes * MIN, filesChanged: 0, branch: null, resultText: "", reason: "Needs a decision", endedBlocked: true });
  return { questions: [], changes: [], changeProjects: {}, reviews: [review("r-alder", "alder", AUDIT_DECISIONS.alder, "dev", 12), review("r-birch", "birch", AUDIT_DECISIONS.birch, "sales", 2)], count: 2 };
}

const artifact = (id, kind, label, mime, over = {}) => ({ id, producer: {}, kind, label, mime, size: 1200, sha256: id.padEnd(64, "a").slice(0, 64), expiresAt: null, availability: "available", checkedAt: null, ...over });

/**
 * What the first 20 requests look like. Scope counts: 12 box, 3 alder, 3 birch, 2 cedar. Texts vary on purpose: plain, raw Markdown, retry
 * chatter, a sentence the project's own summary already says, expired file, older than 7 days.
 */
const HEAD = [
  ["box", "The grocery list is sorted by aisle now.", null, 20],
  ["box", "## Packing list\n- passport\n- charger", null, 35],
  ["alder", "The booking review drawer was reviewed for the test target.", artifact("rcp_alder_page", "page", "booking-review.html", "text/html"), 3],
  ["box", "Retrying the export after the first attempt failed.", null, 50],
  ["birch", "**Pricing** copy is final apart from one phrase.", artifact("rcp_birch_csv", "file", "pricing-tiers.csv", "text/csv"), 55],
  ["box", "Your flight options are in the table below the question.", null, 70],
  ["cedar", "The pipeline now loads customer records in parallel batches instead of one long sequence.", null, 90],
  ["box", "The birthday plan has three venues.", null, 100],
  ["alder", "Quote approval is limited to managers.", null, 130],
  ["box", "The tax summary was drafted.", null, 150],
  ["birch", "The comparison table lists all three tiers.", null, 180],
  ["box", "The reading list has twelve books.", null, 200],
  ["cedar", "Dry run counts match the previous run exactly.", artifact("rcp_cedar_old", "page", "import-report.html", "text/html", { availability: "expired" }), 220],
  ["box", "The recipe was converted to metric.", null, 260],
  ["alder", "Managers can send a request back from the drawer.", null, 300],
  ["box", "Gift ideas are grouped by budget.", null, 330],
  ["birch", "The annual plan now shows its monthly price.", null, 400],
  ["box", "The garden schedule is ready.", null, 450],
  ["box", "The movie shortlist has five titles.", null, 500],
  ["box", "The budget sheet adds up.", null, 540],
];

const POOL = [
  "The footer links were reordered.", "The settings page copy was shortened.", "The nightly job log is cleaner now.", "The invoice template has a new header.",
  "The onboarding checklist has one step fewer.", "The error page now explains what happened.", "The export file names include the date.", "The sidebar groups were renamed.",
];

/**
 * @param {{ requests?: number, now?: number }} [options]
 * @returns {RequestRow[]} newest first, exactly `requests` rows
 */
export function auditRequests({ requests = 50, now = AUDIT_NOW } = {}) {
  /** @type {RequestRow[]} */
  const rows = [];
  for (let i = 0; i < requests; i++) {
    const head = HEAD[i];
    const [slug, finding, file, minutesAgo] = head ?? [i % 4 !== 0 ? "box" : i % 8 === 0 ? "alder" : "birch", POOL[i % POOL.length], null, 600 + (i - 20) * 120];
    const at = now - minutesAgo * MIN;
    const answer = { id: `ans_${i}`, requestRevision: 1, finding, sources: [{ sessionId: `ses_${i}`, messageId: `msg_a${i}`, partId: `prt_${i}`, start: 0, end: finding.length, sourceCreatedAt: at - MIN, sourceCompletedAt: at }], observedAt: at + 1000, recordedAt: at + 1000, artifacts: file ? [file] : [] };
    rows.push({
      request: { projectSlug: slug, requestId: `req_${String(i).padStart(3, "0")}` }, recordRevision: 1, requestRevision: 1,
      title: `${HISTORICAL_MARKER} ${i}: please look at item ${i}`,
      source: { sessionId: `ses_${i}`, span: { userMessageId: `msg_u${i}`, start: 0, end: 12, quote: `${HISTORICAL_MARKER} ${i}` }, createdAt: at - 2 * MIN },
      state: "answer_available", currentAnswer: answer, attempts: { count: 0, current: [] }, updatedAt: at + 1000, sourceAvailable: true,
    });
  }
  return rows;
}

/** The read the box would answer to `requests:list {projectSlug:null, limit}`: the newest `limit` rows and a cursor when there are more. */
export function auditRequestRead(rows, { limit = 20, now = AUDIT_NOW } = {}) {
  return { v: 1, asOf: now, projectionRevision: 1, tracking: { state: "current", message: null }, requests: rows.slice(0, limit), nextCursor: rows.length > limit ? "cursor-page-2" : null };
}

export const AUDIT_CAPABILITIES = { v: 1, supported: true, enabled: true, features: { answers: true, delivery: false, work: true }, viewer: { supported: true, reason: null } };
