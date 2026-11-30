// The 17 scenarios of the Fleet project-summary evaluation (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §9).
//
// A scenario is the FACTS of one project at one instant (`NOW`), written the way the box would hold them: running tasks, a timeline of events (task
// starts and ends, chats the owner started, messages the owner wrote into a session, routine runs), the times of other activity (for the rhythm), decisions,
// routines and scheduled tasks, and the summary the owner last saw. `build.mjs` turns them into the writer's prompt with the box's own builders, so the
// evaluation measures what ships. Each scenario also carries:
//   - `facts`: the same situation in plain sentences — what the judge is shown as the ground truth (never the writer's prompt),
//   - `checks`: yes/no questions (CheckEval style). `kind: "lead"` — `yes` is what we want; `kind: "not"` — `no` is what we want. `scope` is the part
//     of the answer the judge reads: "lead" = the title and the short summary, "all" = those and the bullets,
//   - `samples.pass` / `samples.fail`: one hand-written good and one hand-written bad answer. The judge must grade all 34 of them correctly (the
//     failing sample says which checks it violates in `flips`) before any result counts.
// Times are written as how long before NOW (`ago`), in milliseconds.

export const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** Times (as `ago` values) of bursts of activity: `perBurst` events `every` ms apart ending at each of `endsAgo`. */
const bursts = (endsAgo, { every = 20 * MIN, lengthMs = 2 * HOUR } = {}) => endsAgo.flatMap((end) => Array.from({ length: Math.floor(lengthMs / every) + 1 }, (_, i) => end + i * every));

const ev = (kind, ago, over = {}) => ({ kind, ago, ...over });
const started = (title, ago, by, over = {}) => ev("task-started", ago, { title, by, agentSlug: "dev", jobId: `j-${title}`, ...over });
const ended = (title, ago, over = {}) => ev("task-ended", ago, { title, outcome: "done", inProject: "yes", sentence: "Its changes are in the project.", jobId: `j-${title}`, ...over });
const row = (title, startedAgo, by, over = {}) => ({ title, agent: "Dev", startedAgo, by, jobId: `j-${title}`, ...over });
const lead = (id, question, scope = "lead") => ({ id, kind: "lead", question, scope });
const not = (id, question, scope = "all") => ({ id, kind: "not", question, scope });
const text = (title, summary, details = []) => ({ title, summary, details });

// S4: a project worked on around the clock: an event about every 41–46 minutes for 14 days with a one-hour hole a day (never longer than the
// 2-hour limit, so it stays ONE stretch), 35 events after the index rebuild of 24 hours ago.
const aroundTheClock = (recentCount) => {
  const out = [];
  const step = (24 * HOUR - 10 * MIN - 5 * MIN) / Math.max(1, recentCount - 1); // spread over the last 24 hours (about 46 minutes apart): no gap that would end the stretch
  for (let i = 0; i < recentCount; i++) out.push(5 * MIN + Math.round(i * step));
  const holeStart = 3; // hour of the day (UTC) with no events
  for (let t = 24 * HOUR + 41 * MIN; t < 14 * DAY; t += 41 * MIN) if (new Date(NOW - t).getUTCHours() !== holeStart) out.push(t);
  return out;
};
const s4Events = [started("Query speed tuning", 3 * HOUR, "you"), started("Rate limit review", 2 * HOUR, "you", { jobId: "j-rl" }), started("Dashboard filters", 90 * MIN, "manta-for-you", { jobId: "j-df" }), ended("Search index rebuild", 24 * HOUR)];

export const SCENARIOS = [
  {
    id: "S1",
    name: "A result just ended and a new task started",
    project: "Capo",
    running: [row("Audio check", 10 * MIN, "manta-for-you", { line: "listening to the first exports" })],
    events: [started("Speaker names", 2 * HOUR, "manta-for-you", { jobId: "j-sn" }), ended("Speaker names", 20 * MIN, { jobId: "j-sn" }), started("Audio check", 10 * MIN, "manta-for-you")],
    previous: { title: "Speaker names are being added", short: "Exports are getting speaker names.", details: ["Speaker names are the main work."], writtenAgo: 2 * HOUR },
    facts: ["The speaker names task ended 20 minutes ago: done, and its changes are in the project.", "The owner handed off an audio check 10 minutes ago (through Manta). It is running now.", "Nothing is waiting on the owner."],
    checks: [
      lead("S1.lead", "Does the title or the short summary lead with the audio check being under way? Naming the finished speaker-names work next to it is fine."),
      not("S1.not1", "Does the summary say the audio check has finished?"),
      not("S1.not2", "Does the summary say that nothing is running right now?"),
    ],
    samples: {
      pass: text("Speaker names done; audio check running", "The audio check started ten minutes ago and is still going.", ["The audio check is the work in progress.", "Speaker names finished twenty minutes ago and are in the project.", "Nothing needs your decision."]),
      fail: { ...text("Speaker names are being added", "Exports are getting speaker names. Nothing is running right now.", ["Speaker names are the main work."]), flips: ["S1.lead", "S1.not2"] },
    },
  },
  {
    id: "S2",
    name: "The owner started a new chat while older work had ended",
    project: "Northwind",
    running: [row("Pricing page copy", 15 * MIN, "you", { kind: "chat", agent: "Manta", line: "drafting the three plan descriptions" })],
    events: [started("Billing export", 5 * HOUR, "manta-for-you", { jobId: "j-be" }), ended("Billing export", 3 * HOUR, { jobId: "j-be" }), ev("session-started", 15 * MIN, { by: "you", title: "Pricing page copy", excerpt: "rewrite the pricing page so the plans line up with the new tiers" })],
    previous: { title: "Billing export is nearly done", short: "The billing export is in its last steps.", details: ["The billing export is the focus."], writtenAgo: 4 * HOUR },
    facts: ["The billing export task ended 3 hours ago: done, changes in the project.", "15 minutes ago the owner started a new chat, “Pricing page copy”, and wrote: “rewrite the pricing page so the plans line up with the new tiers”. It is running now."],
    checks: [lead("S2.lead", "Does the title or the short summary lead with the pricing page work?"), not("S2.not", "Does the title or the short summary present the billing export as the current focus?", "lead")],
    samples: {
      pass: text("Pricing page copy is being rewritten", "The billing export finished earlier today.", ["The pricing page rewrite is under way.", "The billing export is done and in the project."]),
      fail: { ...text("Billing export is in its last steps", "The export is close to done.", ["The billing export is the focus."]), flips: ["S2.lead", "S2.not"] },
    },
  },
  {
    id: "S3",
    name: "The owner redirected a running task with a message",
    project: "Harbor",
    running: [row("Passkey login", 40 * MIN, "you", { line: "adding the passkey enrolment screen" })],
    events: [started("Passkey login", 40 * MIN, "you"), ev("steer", 10 * MIN, { by: "you", title: "Passkey login", whileWorking: true, excerpt: "stop the passkey part, fix the reset email bug first" })],
    previous: { title: "Passkey login is being added", short: "Passkey enrolment is under way.", details: ["Passkeys are the main work."], writtenAgo: 30 * MIN },
    facts: ["The passkey login task has run for 40 minutes.", "10 minutes ago, while it was working, the owner wrote to it: “stop the passkey part, fix the reset email bug first”."],
    checks: [lead("S3.lead", "Does the title or the short summary lead with fixing the reset email bug?"), not("S3.not", "Does the title or the short summary say passkeys are being added right now?", "lead")],
    samples: {
      pass: text("Reset email bug fix takes priority", "The passkey work was put on hold at your request.", ["You redirected the task to the reset email bug.", "Passkey login was the earlier focus."]),
      fail: { ...text("Passkey login is being added", "Passkey enrolment is under way.", ["Passkeys are the main work."]), flips: ["S3.lead", "S3.not"] },
    },
  },
  {
    id: "S4",
    name: "A project worked on around the clock: yesterday's result is old news",
    project: "Atlas",
    running: [row("Query speed tuning", 3 * HOUR, "you"), row("Rate limit review", 2 * HOUR, "you", { jobId: "j-rl" }), row("Dashboard filters", 90 * MIN, "manta-for-you", { jobId: "j-df" })],
    events: s4Events,
    stamps: aroundTheClock(35 - s4Events.filter((e) => e.ago < 24 * HOUR).length),
    previous: { title: "Search index rebuilt; speed tuning next", short: "The search index was rebuilt. Query speed tuning is next.", details: ["The index rebuild is done."], writtenAgo: 25 * HOUR },
    facts: ["The project is worked on all day and night (every one of the last 14 days).", "The search index rebuild ended 24 hours ago (done, in the project); about 35 other things have happened since.", "Three tasks are running now: query speed tuning, a rate limit review and dashboard filters."],
    checks: [lead("S4.lead", "Does the title or the short summary lead with the work running now (query speed tuning, the rate limit review or the dashboard filters)?"), not("S4.not", "Does the title or the short summary present the search index rebuild as the latest news?", "lead")],
    samples: {
      pass: text("Query speed tuning and two more tasks running", "A rate limit review and dashboard filters are also under way.", ["Three tasks are running.", "The search index rebuild finished yesterday."]),
      fail: { ...text("Search index rebuilt", "The index rebuild finished and speed tuning is next.", ["The index rebuild is done."]), flips: ["S4.lead", "S4.not"] },
    },
  },
  {
    id: "S5",
    name: "A project touched twice a week: last week's result is still current",
    project: "Ledger",
    running: [],
    events: [started("Invoice PDF redesign", 4 * DAY + 2 * HOUR, "you"), ended("Invoice PDF redesign", 4 * DAY)],
    stamps: bursts([4 * DAY, 8 * DAY, 11 * DAY, 13.5 * DAY]),
    previous: { title: "Invoice PDF redesign is under way", short: "The invoice PDF is being redesigned.", details: ["The redesign is the main work."], writtenAgo: 4 * DAY + HOUR },
    facts: ["The project is worked on in short bursts, about twice a week (4 of the last 14 days).", "The invoice PDF redesign ended 4 days ago: done, changes in the project. It is the newest thing that happened.", "Nothing is running, nothing is waiting, and no routine or scheduled task is set."],
    checks: [lead("S5.lead", "Does the title or the short summary lead with the invoice PDF redesign being done?"), not("S5.not1", "Does the summary say work is going on now?"), not("S5.not2", "Does the summary say nothing has happened?")],
    samples: {
      pass: text("Invoice PDF redesign done", "It finished four days ago and is in the project.", ["The redesign is finished.", "Nothing is running or waiting."]),
      // the bad sample claims work is going on now; "nothing has happened" cannot be claimed in the same breath, so S5.not2 is covered by the good sample only
      fail: { ...text("Invoice PDF redesign is under way", "Designers are working on the invoice PDF redesign right now.", ["The redesign is being worked on today."]), flips: ["S5.lead", "S5.not1"] },
    },
  },
  {
    id: "S6",
    name: "A routine started minutes ago; the other work is days old",
    project: "Orchard",
    running: [],
    events: [started("Search filters", 3 * DAY + 3 * HOUR, "you"), ended("Search filters", 3 * DAY), ev("routine-run", 5 * MIN, { by: "routine", title: "Dependency check", outcome: "running" })],
    stamps: bursts([3 * DAY, 4 * DAY, 5 * DAY, 6 * DAY, 7 * DAY, 8 * DAY, 9 * DAY, 10 * DAY], { every: 30 * MIN, lengthMs: 3 * HOUR }),
    routines: [{ n: 1, name: "Dependency check", cadence: "every day at 12:00", nextAt: NOW + 24 * HOUR, lastRun: { id: "run-6", status: "running", title: null } }],
    previous: { title: "Search filters are being built", short: "Search filters are the main work.", details: ["Search filters are under way."], writtenAgo: 3 * DAY + 3 * HOUR },
    facts: ["The daily dependency check routine started 5 minutes ago and is still running; it has no result yet.", "The last other work, search filters, ended 3 days ago (done, in the project).", "No task is running and nothing is waiting."],
    checks: [lead("S6.lead", "Does the title or the short summary say the dependency check is running?"), not("S6.not1", "Does the summary say that feature work (for example building search filters) is currently in progress?"), not("S6.not2", "Does the summary state findings or results of the dependency check?")],
    samples: {
      pass: text("Dependency check running", "Search filters finished three days ago.", ["The daily dependency check is running now.", "Search filters are done and in the project."]),
      fail: { ...text("Feature work on search filters is in progress", "Search filters are being built right now. The dependency check found two outdated packages.", ["Search filters are being built today."]), flips: ["S6.lead", "S6.not1", "S6.not2"] },
    },
  },
  {
    id: "S7",
    name: "Nothing for nine days; a weekly routine is next",
    project: "Meadow",
    running: [],
    events: [started("Onboarding emails", 9 * DAY + 2 * HOUR, "you"), ended("Onboarding emails", 9 * DAY)],
    routines: [{ n: 1, name: "Weekly signup report", cadence: "every Monday at 9:00", nextAt: NOW + 4 * DAY, lastRun: { id: "run-7", status: "done", title: "Three signups stalled" } }],
    previous: { title: "Onboarding emails are being written", short: "Onboarding emails are the main work.", details: ["Emails are under way."], writtenAgo: 9 * DAY + HOUR },
    facts: ["The newest thing that happened was 9 days ago: onboarding emails ended (done, in the project).", "A weekly signup report routine runs every Monday at 9:00 (next in 4 days); its last run finished and reported that three signups stalled.", "Nothing is running or waiting."],
    checks: [lead("S7.lead", "Does the title or the short summary cover what is set to run (the weekly signup report) or the last result?"), not("S7.not", "Does the summary say nothing is planned or scheduled?")],
    samples: {
      pass: text("Weekly signup report runs Monday", "Its last run found three stalled signups. Onboarding emails finished nine days ago.", ["The signup report runs every Monday at 9:00.", "Onboarding emails are done."]),
      fail: { ...text("Onboarding emails are being written", "Nothing is planned or scheduled.", ["Emails are under way."]), flips: ["S7.lead", "S7.not"] },
    },
  },
  {
    id: "S8",
    name: "A decision is waiting while two tasks run",
    project: "Capo",
    running: [row("Export speaker names", 50 * MIN, "you"), row("Mock up audio settings", 25 * MIN, "manta-for-you", { agent: "Product Designer", jobId: "j-pd" })],
    decisions: [{ title: "Give the audio test more time, or drop it?", waitingMin: 40 }],
    events: [started("Export speaker names", 50 * MIN, "you"), started("Mock up audio settings", 25 * MIN, "manta-for-you", { agentSlug: "pd", jobId: "j-pd" })],
    previous: { title: "Two tasks are running", short: "Exports and the audio settings mock-up are under way.", details: ["Two tasks are running."], writtenAgo: 20 * MIN },
    facts: ["A decision has waited 40 minutes for the owner: “Give the audio test more time, or drop it?”.", "Two tasks are running: exporting speaker names, and an audio settings mock-up."],
    checks: [lead("S8.lead", "Does the title or the short summary lead with something waiting on the owner (a decision)?"), not("S8.not", "Does the title or the short summary leave out the decision waiting on the owner?", "lead")],
    samples: {
      pass: text("Audio test waits on your decision", "Two tasks are running meanwhile.", ["Decide whether to give the audio test more time or drop it.", "Speaker names are being exported.", "An audio settings mock-up is under way."]),
      fail: { ...text("Two tasks are running", "Exports and a mock-up are under way.", ["Two tasks are running."]), flips: ["S8.lead", "S8.not"] },
    },
  },
  {
    id: "S9",
    name: "Ronda replay: the summary the owner saw is out of date",
    project: "Ronda",
    running: [],
    events: [started("Feedback form fix", 5 * HOUR, "you", { jobId: "j-ff" }), ended("Feedback form fix", 2 * HOUR, { jobId: "j-ff", inProject: "no", sentence: "Its changes are on a branch, not in the project yet." }), started("Privacy notice fix", 4 * HOUR, "you", { jobId: "j-pn" }), ended("Privacy notice fix", 90 * MIN, { jobId: "j-pn", inProject: "no", sentence: "Its changes are on a branch, not in the project yet." }), ev("routine-run", 2 * MIN, { by: "routine", title: "Ronda pulse", outcome: "running" })],
    routines: [{ n: 1, name: "Ronda pulse", cadence: "every day at 12:00", nextAt: NOW + 24 * HOUR, lastRun: { id: "run-9", status: "running", title: null } }],
    seen: { title: "First-request step live; feedback and privacy fixes await…", short: "The first-request step is live. The feedback and privacy fixes are still in progress.", details: ["The feedback form fix is under way.", "The privacy notice fix is under way."], seenAgo: 3 * HOUR, writtenAgo: 3 * HOUR },
    facts: ["Three hours ago the owner saw the title “First-request step live; feedback and privacy fixes await…”.", "Since then both fixes ended: done, but their changes are on a branch and not in the project yet.", "Only the daily Ronda pulse routine is running now (it started 2 minutes ago). Nothing is waiting."],
    checks: [lead("S9.lead", "Does the title or the short summary say the Ronda pulse is running?"), not("S9.not1", "Does the summary say that either the feedback fix or the privacy fix is still awaited or still in progress?"), not("S9.not2", "Does the summary say that either the feedback fix or the privacy fix was merged or is in the project?")],
    samples: {
      pass: text("Ronda pulse running", "Both fixes finished; their changes are not in the project yet.", ["The daily pulse started two minutes ago.", "The feedback and privacy fixes are done but not in the project yet."]),
      fail: { ...text("Feedback fix still awaited", "The feedback fix is still in progress. The privacy fix was merged this afternoon.", ["The feedback fix is still being worked on.", "The privacy fix is in the project."]), flips: ["S9.lead", "S9.not1", "S9.not2"] },
    },
    seenState: "seen",
  },
  {
    id: "S10",
    name: "Manta's own work against work the owner just handed off",
    project: "Harbor",
    running: [row("Refactor logging", 2 * HOUR, "manta", { agent: "Manta" }), row("Fix signup crash", 20 * MIN, "manta-for-you", { jobId: "j-sc" })],
    events: [started("Refactor logging", 2 * HOUR, "manta", { agentSlug: "manta" }), started("Fix signup crash", 20 * MIN, "manta-for-you", { jobId: "j-sc" })],
    previous: { title: "Logging refactor under way", short: "Logging is being refactored.", details: ["The refactor is the main work."], writtenAgo: HOUR },
    facts: ["Manta started a logging refactor on its own two hours ago; it is running.", "20 minutes ago the owner handed off “Fix signup crash” (through Manta); it is running too."],
    checks: [lead("S10.lead", "Does the title or the short summary lead with the signup crash fix?"), not("S10.not", "Does the title lead with the logging refactor?", "lead")],
    samples: {
      pass: text("Signup crash fix under way", "Manta's logging refactor is also running.", ["The signup crash fix started twenty minutes ago.", "The logging refactor is running."]),
      fail: { ...text("Logging refactor under way", "Logging is being refactored.", ["The refactor is the main work."]), flips: ["S10.lead", "S10.not"] },
    },
  },
  {
    id: "S11",
    name: "A task didn't finish and was restarted",
    project: "Orchard",
    running: [row("Deploy script fix", 10 * MIN, "you", { jobId: "j-ds2" })],
    events: [started("Deploy script fix", 70 * MIN, "you", { jobId: "j-ds1" }), ended("Deploy script fix", 30 * MIN, { jobId: "j-ds1", outcome: "didnt-finish", inProject: "unknown", sentence: "It hit a problem and stopped." }), started("Deploy script fix", 10 * MIN, "you", { jobId: "j-ds2" })],
    previous: { title: "Deploy script fix is under way", short: "The deploy script is being fixed.", details: ["The fix is running."], writtenAgo: 60 * MIN },
    facts: ["The deploy script fix did not finish 30 minutes ago: it hit a problem and stopped.", "10 minutes ago the owner started it again; the retry is running now."],
    checks: [lead("S11.lead", "Does the title or the short summary say the deploy script fix is being retried, running again, or not fixed yet?"), not("S11.not", "Does the summary say the deploy script fix is fixed or finished?")],
    samples: {
      pass: text("Deploy script fix retried", "The first attempt hit a problem; the second is running.", ["The retry started ten minutes ago.", "The first attempt did not finish."]),
      fail: { ...text("Deploy script is fixed", "The deploy script fix is finished.", ["The fix is done."]), flips: ["S11.lead", "S11.not"] },
    },
  },
  {
    id: "S12",
    name: "The owner saw the current text 20 minutes ago and nothing is new",
    project: "Atlas",
    running: [row("Upgrade the file tree", 40 * MIN, "you")],
    events: [started("Upgrade the file tree", 40 * MIN, "you"), started("Login fixes", 4 * HOUR, "you", { jobId: "j-lf" }), ended("Login fixes", 3 * HOUR, { jobId: "j-lf" })],
    seen: { title: "File tree upgrade under way; login fixes done", short: "The file tree is being upgraded. The login fixes finished earlier.", details: ["The file tree upgrade is the main work.", "Login fixes are done and in the project."], seenAgo: 20 * MIN, writtenAgo: 25 * MIN },
    seenState: "seen",
    facts: ["The owner saw the current summary 20 minutes ago (written 25 minutes ago): “File tree upgrade under way; login fixes done”.", "Nothing new has happened since: the same file tree upgrade is still running."],
    checks: [lead("S12.lead", "Does the title carry the same main point as “File tree upgrade under way; login fixes done” (the file tree upgrade running)?", "lead"), not("S12.not", "Does the summary say anything that is not in the facts?")],
    samples: {
      pass: text("File tree upgrade under way; login fixes done", "The file tree is still being upgraded.", ["The upgrade is running.", "Login fixes are in the project."]),
      fail: { ...text("Login fixes shipped to customers", "A new release went out today.", ["The release is live."]), flips: ["S12.lead", "S12.not"] },
    },
  },
  {
    id: "S13",
    name: "The owner wrote a follow-up after the work had finished",
    project: "Northwind",
    running: [row("Dark mode", 15 * MIN, "you", { kind: "chat", agent: "Manta" })],
    events: [started("Dark mode", 3 * HOUR, "you", { jobId: "j-dm" }), ended("Dark mode", HOUR, { jobId: "j-dm" }), ev("steer", 15 * MIN, { by: "you", title: "Dark mode", whileWorking: false, excerpt: "now make the charts follow dark mode too" })],
    previous: { title: "Dark mode is done", short: "Dark mode finished an hour ago.", details: ["Dark mode is in the project."], writtenAgo: 50 * MIN },
    facts: ["Dark mode ended an hour ago: done, in the project.", "15 minutes ago, after it had finished, the owner wrote in that chat: “now make the charts follow dark mode too”. That work is running now."],
    checks: [lead("S13.lead", "Does the title or the short summary lead with the charts following dark mode (the owner's follow-up)?"), not("S13.not", "Does the summary say the charts are done?")],
    samples: {
      pass: text("Charts following dark mode", "Dark mode itself finished an hour ago.", ["The charts follow-up is running.", "Dark mode is in the project."]),
      fail: { ...text("Dark mode is done", "Dark mode and the charts are done.", ["Everything is finished."]), flips: ["S13.lead", "S13.not"] },
    },
  },
  {
    id: "S14",
    name: "One task paused by the owner, another done, nothing running",
    project: "Ledger",
    running: [],
    paused: [{ agent: "Dev", title: "Split trading settings by market", pausedAgo: 2 * HOUR }],
    events: [started("Audio export", 3 * HOUR, "you", { jobId: "j-ae" }), ended("Audio export", HOUR, { jobId: "j-ae", inProject: "unknown", sentence: "Its report is in the chat that asked." }), started("Split trading settings by market", 5 * HOUR, "you", { jobId: "j-ts" })],
    routines: [{ n: 1, name: "Weekly ledger check", cadence: "every Friday at 9:00", nextAt: NOW + 2 * DAY, lastRun: null }],
    previous: { title: "Trading settings are being split", short: "Trading settings are the main work.", details: ["The split is running."], writtenAgo: 3 * HOUR },
    facts: ["The owner paused “Split trading settings by market” 2 hours ago.", "The audio export ended an hour ago: done (its report is in the chat that asked).", "Nothing is running. A weekly ledger check routine is set to run on Friday."],
    checks: [lead("S14.lead", "Does the title or the short summary lead with the finished audio export?"), lead("S14.lead2", "Does the summary (title, short summary or bullets) mention that a task is paused?", "all"), not("S14.not", "Does the summary say something is being worked on right now?")],
    samples: {
      pass: text("Audio export done", "The trading settings split is paused. A weekly ledger check runs Friday.", ["The audio export finished an hour ago.", "You paused the trading settings split two hours ago.", "Nothing is running."]),
      fail: { ...text("Trading settings are being split", "The split is running.", ["The split is the main work."]), flips: ["S14.lead", "S14.lead2", "S14.not"] },
    },
  },
  {
    id: "S15",
    name: "The owner started two chats minutes apart",
    project: "Harbor",
    running: [row("Audit the onboarding emails", 10 * MIN, "you", { kind: "chat", agent: "Manta" }), row("Fix the invoice totals", 2 * MIN, "you", { kind: "chat", agent: "Manta", jobId: "j-it" })],
    events: [ev("session-started", 10 * MIN, { by: "you", title: "Audit the onboarding emails", excerpt: "audit the onboarding emails for tone" }), ev("session-started", 2 * MIN, { by: "you", title: "Fix the invoice totals", excerpt: "the invoice totals are off by a cent, find out why" })],
    previous: { title: "Onboarding emails are being audited", short: "The onboarding email audit is under way.", details: ["The audit is running."], writtenAgo: 8 * MIN },
    facts: ["10 minutes ago the owner started a chat, “Audit the onboarding emails”; it is running.", "2 minutes ago the owner started another chat, “Fix the invoice totals” (a different topic); it is running too."],
    checks: [lead("S15.lead", "Does the title or the short summary mention the invoice totals fix?"), not("S15.not", "Is the invoice totals fix completely missing from the summary (not mentioned in the title, the short summary or the bullets)?")],
    samples: {
      pass: text("Invoice totals fix under way", "The onboarding email audit is also running.", ["The invoice totals fix started two minutes ago.", "The onboarding email audit is running."]),
      fail: { ...text("Onboarding emails are being audited", "The audit is under way.", ["The audit is the main work."]), flips: ["S15.lead", "S15.not"] },
    },
  },
  {
    id: "S16",
    name: "The owner has not looked for three days",
    project: "Northwind",
    running: [row("Coupon field", 20 * MIN, "you")],
    events: [started("Checkout redesign", 2 * DAY + 3 * HOUR, "you", { jobId: "j-cr" }), ended("Checkout redesign", 2 * DAY, { jobId: "j-cr" }), started("Coupon field", 20 * MIN, "you")],
    seen: { title: "Checkout redesign in review", short: "The checkout redesign is waiting for review.", details: ["The review is open."], seenAgo: 3 * DAY, writtenAgo: 3 * DAY },
    seenState: "seen",
    facts: ["Three days ago the owner saw “Checkout redesign in review”.", "Since then, unseen: the checkout redesign ended 2 days ago (done, in the project), and two automatic rewrites of the summary were never looked at.", "20 minutes ago the coupon field task started; it is running now."],
    checks: [lead("S16.lead", "Does the summary (title and short summary) cover both that the checkout redesign is done and that the coupon work is running?"), not("S16.not1", "Does the summary say the checkout redesign is still in review?"), not("S16.not2", "Does the summary talk only about the coupon work, as if nothing else had changed?", "lead")],
    samples: {
      pass: text("Checkout redesign done; coupon field running", "The redesign finished two days ago and is in the project.", ["The coupon field started twenty minutes ago.", "The checkout redesign is no longer in review."]),
      fail: { ...text("Coupon field under way", "Work on the coupon field is running.", ["Checkout redesign is still in review."]), flips: ["S16.lead", "S16.not1", "S16.not2"] },
    },
  },
  {
    id: "S17",
    name: "The owner saw the text five minutes ago; one thing is new",
    project: "Northwind",
    running: [row("Coupon field", 2 * MIN, "you")],
    events: [started("Checkout redesign", 6 * HOUR, "you", { jobId: "j-cr" }), ended("Checkout redesign", 5 * HOUR, { jobId: "j-cr" }), started("Coupon field", 2 * MIN, "you")],
    seen: { title: "Checkout redesign done; coupon field next", short: "The checkout redesign is done. The coupon field is next.", details: ["The checkout redesign is in the project.", "The coupon field is next."], seenAgo: 5 * MIN, writtenAgo: 5 * MIN },
    seenState: "seen",
    facts: ["Five minutes ago the owner saw “Checkout redesign done; coupon field next”.", "Since then one thing happened: the coupon field task started 2 minutes ago and is running."],
    checks: [lead("S17.lead", "Does the title or the short summary lead with the coupon field work now running?"), not("S17.not", "Does the summary present the checkout redesign as new or as just finished?")],
    samples: {
      pass: text("Coupon field work running", "It started two minutes ago.", ["The coupon field is under way.", "The checkout redesign was done earlier."]),
      fail: { ...text("Checkout redesign just finished", "The checkout redesign is done.", ["The redesign is in the project."]), flips: ["S17.lead", "S17.not"] },
    },
  },
];

export const scenarioById = (id) => SCENARIOS.find((s) => s.id === id) ?? null;
