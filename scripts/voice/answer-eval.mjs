#!/usr/bin/env node
// Asks the real voice lookup (src/server/voice/lookup.mjs) some questions on this box and prints each answer and its times. Each question
// is one paid call to the writer (the box's Summary model). It only reads: nothing is sent or tapped. Answers are printed, never written.
//
//   node scripts/voice/answer-eval.mjs --questions <file outside the repo> [--effort default|low] [--runs 3] [--sandbox]
//
// `low` is what a voice call uses when the model offers it; the effort asked for is printed with each answer.
// `--sandbox` writes through a throwaway OpenCode running this checkout's Claude plugin (sandboxWriter.mjs), and prints the effort that
// really went to the model. Nothing of the box's OpenCode is changed or restarted.
//
// The file: [{ "slug": "harbor", "name": "Harbor", "names": ["Harbor"], "question": "Has Nora replied?", "lookFor": "Nora replied",
//              "words": "has Nora replied", "language": "en" }]   (`names`, `words`, `language` optional)
// A follow-up also gives the call's last question and answer, and `"again": true` when it objects to that answer:
//              { …, "words": "no, look at the 8:16 message", "previous": { "question": "Is it live?", "answer": "Not yet." }, "again": true }
//
// Run it on the box, as the box's user, with manta-server and OpenCode running: status and open questions are read over the server's own
// /rpc, the rest from the box's stores (the tracker from a temporary copy that is deleted at the end).
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadAuth } from "../../src/server/auth.mjs";
import { runDbTask } from "../../src/server/dbOffload.mjs";
import { internalSessionIds } from "../../src/server/internalSessions.mjs";
import { createSecretScanner } from "../../src/server/knowledge/secretScan.mjs";
import { createSessionMap } from "../../src/server/knowledge/sessionMap.mjs";
import { createOriginStore } from "../../src/server/commandOrigins.mjs";
import { createHandoffFiles, createHandoffStore } from "../../src/server/handoff/store.mjs";
import { summariesOf } from "../../src/server/handoff/engine.mjs";
import { readJsonSync } from "../../src/server/jsonStore.mjs";
import { createPromptOrigins } from "../../src/server/promptOrigins.mjs";
import { configGet } from "../../src/server/local.mjs";
import * as oc from "../../src/server/opencode.mjs";
import { createSummaryStore, WRITER_VERSION } from "../../src/server/projectSummaries.mjs";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createTrackerEngine } from "../../src/server/tracker/engine.mjs";
import { createTranscriptIndex } from "../../src/server/transcriptIndex.mjs";
import { createLookup } from "../../src/server/voice/lookup.mjs";
import { projectWindowOf } from "../../src/server/voice/window.mjs";
import { lowEffortWriter } from "../../src/server/voice/wiring.mjs";
import { createWorkFeed } from "../../src/server/work/feed.mjs";
import { statePath } from "../../src/shared/paths.mjs";
import { readStoredSummaryModel } from "../../src/server/summaryModel.mjs";
import { startSandboxWriter } from "./sandboxWriter.mjs";

const { values } = parseArgs({ options: { questions: { type: "string" }, effort: { type: "string", default: "default" }, runs: { type: "string", default: "1" }, sandbox: { type: "boolean", default: false } } });
const runs = Number(values.runs);
if (!values.questions || !["default", "low"].includes(values.effort) || !Number.isInteger(runs) || runs < 1) {
  console.error("usage: node scripts/voice/answer-eval.mjs --questions <file outside the repo> [--effort default|low] [--runs 3] [--sandbox]");
  process.exit(2);
}
const repo = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
if (realpathSync(values.questions).startsWith(repo + sep)) {
  console.error("The questions file must be outside the repo: it holds real names.");
  process.exit(2);
}
const questions = JSON.parse(readFileSync(values.questions, "utf8"));
const model = readStoredSummaryModel(await configGet());
if (!model) throw new Error("this box has no Summary model set");
const auth = loadAuth();
if (!auth?.box_token) throw new Error("couldn't read the box token");

const server = `http://127.0.0.1:${Number(process.env.MANTA_MOBILE_PORT ?? 8787)}`;
async function rpc(channel, arg) {
  const res = await fetch(`${server}/rpc/${channel}`, {
    method: "POST",
    headers: { authorization: `Bearer ${auth.box_token}`, "content-type": "application/json" },
    body: JSON.stringify({ args: arg === undefined ? [] : [arg] }),
  });
  if (!res.ok) throw Object.assign(new Error(`${channel} failed`), { status: res.status });
  return (await res.json()).result;
}

const scratch = mkdtempSync(join(tmpdir(), "manta-answer-eval-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));

// the live stores are opened read-only; the tracker engine and the record of who sent each prompt write at start, so they get copies
function copyOf(folder) {
  const copy = join(scratch, `${folder}.sqlite`);
  const live = new DatabaseSync(statePath(folder, "state.sqlite"), { readOnly: true });
  live.prepare("VACUUM INTO ?").run(copy);
  live.close();
  return copy;
}
const requestStore = createRequestStore({ path: copyOf("requests") });
const promptOrigins = createPromptOrigins({ path: copyOf("knowledge") });
const commandOrigins = createOriginStore({ load: () => readJsonSync(statePath("command-origins.json"), {}) });
const handoffs = createHandoffStore({ files: createHandoffFiles({ file: statePath("handoffs.json"), dir: statePath("handoff-records") }) }).load()?.records ?? {};
const tracker = createTrackerEngine({ requestStore, autoKick: false });
const feed = createWorkFeed({ handle: requestStore.trackerHandle(), versionOf: () => 0 });
const sessionMap = createSessionMap({ state: { db: new DatabaseSync(statePath("knowledge", "state.sqlite"), { readOnly: true }) } });
const transcripts = createTranscriptIndex({ provenance: internalSessionIds });
const summaries = createSummaryStore({ path: join(statePath("agents"), ".project-summaries.json") });
const scanner = createSecretScanner();
const summaryWriter = async () => ({ providerID: model.providerID, modelID: model.modelID });
const you = (slug) => ({ kind: "you", id: "user", project: slug });
const sandbox = values.sandbox ? await startSandboxWriter(model) : null;

const lookup = createLookup({
  workProject: (slug) => rpc("work:project", { project: slug }),
  needsYou: () => rpc("agents:needs-you"),
  trackerItems: (slug, cursor) => tracker.read(you(slug), { project: slug, state: ["open", "active", "done", "dropped"], cursor }),
  readItem: (slug, id) => tracker.read(you(slug), { project: slug, item: id }),
  taskResult: (slug, id) => feed.taskResult({ project: slug, item: id }),
  summary: async (slug) => {
    const entry = (await summaries.load())?.projects?.[slug];
    return entry?.writerVersion === WRITER_VERSION ? entry : null;
  },
  searchConversations: (slug, query) => transcripts.searchTranscripts({ query, directories: sessionMap.directoriesFor([slug]), anyTerms: true, limit: 50, withText: true }),
  projectWindow: projectWindowOf({
    sessionsFor: (slug) => sessionMap.sessionsFor(slug),
    internalSessions: internalSessionIds,
    runDbTask,
    originRecords: (ids) => promptOrigins.getRecords(ids),
    coverageStart: () => promptOrigins.userSessions().since,
    commandOf: (id) => commandOrigins.get(id),
    deliveredPreamble: (sid) => summariesOf(handoffs, sid).asSuccessor,
  }),
  trackerEvents: (slug, range) => tracker.eventsBetween(you(slug), { project: slug, ...range }),
  sessionProject: (sid) => sessionMap.get(sid)?.slug ?? null,
  internalSessions: internalSessionIds,
  redactor: () => scanner.snapshot(),
  writer: values.effort === "low" ? lowEffortWriter({ writer: summaryWriter, listModels: () => oc.listModels({}, { strict: true }) }) : summaryWriter,
  generate: sandbox ? sandbox.generate : (a) => oc.generateTextStrict(a),
});

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
for (const [i, q] of questions.entries()) {
  for (let run = 1; run <= runs; run++) {
    const started = Date.now();
    const out = await lookup({ slug: q.slug, name: q.name, names: q.names ?? [q.name], question: q.question, words: q.words ?? q.question, lookFor: q.lookFor, previous: q.previous ?? null, again: q.again === true, language: q.language ?? "en" });
    const { stats } = out;
    console.log(`\n#${i + 1}.${run} ${q.question}\n  ${out.say}`);
    if (out.detail) console.log(`  detail: ${out.detail}`);
    console.log(`  total ${seconds(Date.now() - started)} (gather ${seconds(stats.gatherMs)}, write ${seconds(stats.writeMs)}) · ${stats.model} · effort ${stats.effort}`);
    if (sandbox) console.log(`  effort sent to the model: ${sandbox.effortsSent().join(", then ") || "no request"}`);
    console.log(`  found ${out.found}${stats.failed ? ` · failed ${stats.failed} ${(stats.refused ?? []).join(",")}` : ""}${stats.unread.length ? ` · unread ${stats.unread.join(",")}` : ""}`);
    console.log(`  readers ${Object.entries(stats.readerMs).map(([name, ms]) => `${name} ${seconds(ms)}`).join(", ")}`);
  }
}
await transcripts.stop();
await sandbox?.stop();
process.exit(0);
