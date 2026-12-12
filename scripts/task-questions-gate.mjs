#!/usr/bin/env node
// Read-only corpus gate for the question-retention sweep (taskQuestions.mjs): runs the real sweep against COPIES of
// `.questions.json` and `delegate-jobs.json` in a scratch folder and prints each question's state before and after.
//   node scripts/task-questions-gate.mjs <scratch-dir>      (scratch holds agents/.questions.json and delegate-jobs.json copies)
// Nothing is sent: the delegate / opencode fakes refuse every call that would reach a task.
import { createTaskQuestions } from "../src/server/taskQuestions.mjs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// The two delegate.mjs functions the sweep uses, restated so this script needs no installed dependencies (delegate.mjs pulls in the
// whole server): `rootJobOf` is delegate.mjs's, `loadJobsStrict` reads `{jobs: [...]}` and throws on anything else.
const rootJobOf = (job) => job?.rootJobId ?? job?.architect?.rootJobId ?? job?.id;
async function loadJobsStrict(path) {
  const parsed = JSON.parse(await readFile(path, "utf-8"));
  if (!Array.isArray(parsed?.jobs)) throw new Error("the jobs store has no jobs list");
  return parsed.jobs;
}

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node scripts/task-questions-gate.mjs <scratch-dir>");
  process.exit(2);
}
const jobsPath = join(dir, "delegate-jobs.json");
const questionsPath = join(dir, "agents", ".questions.json");
const read = async () => JSON.parse(await readFile(questionsPath, "utf-8")).questions;
const refuse = (what) => async () => {
  throw new Error(`gate: ${what} must not be called`);
};

const before = await read();
const hints = [];
const tq = createTaskQuestions({
  root: join(dir, "agents"),
  publish: (p) => hints.push(p),
  delegate: {
    rootJobOf,
    loadRecords: () => loadJobsStrict(jobsPath),
    loadRecordsStrict: () => loadJobsStrict(jobsPath),
    deliverToTask: refuse("deliverToTask"),
    addJobMilestone: refuse("addJobMilestone"),
  },
  oc: { replyQuestion: refuse("replyQuestion"), readMessageStrict: refuse("readMessageStrict"), listQuestions: async () => [] },
});
const openBefore = (await tq.listOpen({})).length;
await tq.sweep();
const after = await read();
const openAfter = (await tq.listOpen({})).length;
const jobs = await loadJobsStrict(jobsPath);
const roots = new Set(jobs.map(rootJobOf));
const ago = (t) => `${((Date.now() - t) / 3_600_000).toFixed(1)}h`;
console.log("id\tasked\ttask exists\tbefore\tafter\twhy\tproject\tquestion");
for (const b of before) {
  const a = after.find((x) => x.id === b.id);
  console.log([b.id, ago(b.askedAt), roots.has(b.rootJobId) ? "yes" : "no", b.state, a?.state ?? "(pruned)", a?.state === "lapsed" ? a.error : "", b.project ?? "", (b.questions?.[0]?.question ?? "").slice(0, 60)].join("\t"));
}
const changed = before.filter((b) => after.find((x) => x.id === b.id)?.state !== b.state).length;
console.log(`\nopen before: ${openBefore}, open after: ${openAfter}, questions changed: ${changed}, hints: ${hints.length}`);
