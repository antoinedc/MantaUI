#!/usr/bin/env node
// Asks the real voice lookup (src/server/voice/lookup.mjs) some questions on this box and prints each answer and its times. Each question
// is one paid call to the writer a voice call would use (wiring.mjs `answerWriter`: Claude Sonnet 5.5 at low effort, else the Summary
// model). It only reads: nothing is sent or tapped. Answers are printed, never written.
//
//   node scripts/voice/answer-eval.mjs --questions <file outside the repo> [--runs 3] [--ahead] [--sandbox]
//
// `--ahead` asks as a call does: the reading starts, the question follows 1.7 s later, and the time is counted from there. A question
// makes more than one paid call, three at most, when its reply is refused or the writer doesn't reply within 35 s. Printed with each
// answer: its times and sizes, the length of what is said, why a reply was asked again, the model and the effort asked for.
// `--sandbox` writes through a throwaway OpenCode running this checkout's Claude plugin (sandboxWriter.mjs), and prints the model and
// effort that really went out. Nothing of the box's OpenCode is changed or restarted.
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
import { projectWindowOf, senderRule } from "../../src/server/voice/window.mjs";
import { answerWriter } from "../../src/server/voice/wiring.mjs";
import { createWorkFeed } from "../../src/server/work/feed.mjs";
import { statePath } from "../../src/shared/paths.mjs";
import { readStoredSummaryModel } from "../../src/server/summaryModel.mjs";
import { startSandboxWriter } from "./sandboxWriter.mjs";

const { values } = parseArgs({ options: { questions: { type: "string" }, runs: { type: "string", default: "1" }, ahead: { type: "boolean", default: false }, sandbox: { type: "boolean", default: false } } });
const runs = Number(values.runs);
if (!values.questions || !Number.isInteger(runs) || runs < 1) {
  console.error("usage: node scripts/voice/answer-eval.mjs --questions <file outside the repo> [--runs 3] [--ahead] [--sandbox]");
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

const hisWords = senderRule({
  originRecords: (ids) => promptOrigins.getRecords(ids),
  coverageStart: () => promptOrigins.userSessions().since,
  commandOf: (id) => commandOrigins.get(id),
  deliveredPreamble: (sid) => summariesOf(handoffs, sid).asSuccessor,
});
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
    hisWords,
  }),
  hisWords,
  trackerEvents: (slug, range) => tracker.eventsBetween(you(slug), { project: slug, ...range }),
  sessionProject: (sid) => sessionMap.get(sid)?.slug ?? null,
  internalSessions: internalSessionIds,
  redactor: () => scanner.snapshot(),
  writer: answerWriter({ writer: summaryWriter, listModels: () => oc.listModels({}, { strict: true }) }),
  generate: sandbox ? sandbox.generate : (a) => oc.generateTextStrict(a),
});

const CHOICE_MS = 1700; // the median time the chooser takes
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
for (const [i, q] of questions.entries()) {
  for (let run = 1; run <= runs; run++) {
    if (values.ahead) {
      lookup.ahead(q.slug);
      await new Promise((resolve) => setTimeout(resolve, CHOICE_MS));
    }
    const started = Date.now();
    const out = await lookup({ slug: q.slug, name: q.name, names: q.names ?? [q.name], others: q.others ?? [], question: q.question, words: q.words ?? q.question, lookFor: q.lookFor, previous: q.previous ?? null, again: q.again === true, language: q.language ?? "en" });
    const { stats } = out;
    console.log(`\n#${i + 1}.${run} ${q.question}\n  ${out.say}`);
    if (out.full && out.full !== out.say) console.log(`  on screen: ${out.full}`);
    console.log(`  total ${seconds(Date.now() - started)} · ${stats.model} · effort ${stats.effort}`);
    console.log(`  calls ${stats.attempts ?? "?"}${stats.retry ? ` (asked again: ${stats.retry})` : ""} · say ${out.say?.length ?? 0} chars · gatherMs ${stats.gatherMs} · writeMs ${stats.writeMs} · promptChars ${stats.promptChars} · replyChars ${stats.replyChars}`);
    if (sandbox) console.log(`  sent to the model: ${sandbox.sent().join(", then ") || "no request"}`);
    console.log(`  found ${out.found}${stats.failed ? ` · failed ${stats.failed} ${(stats.refused ?? []).join(",")}` : ""}${stats.unread.length ? ` · unread ${stats.unread.join(",")}` : ""}`);
    console.log(`  readers ${Object.entries(stats.readerMs).map(([name, ms]) => `${name} ${seconds(ms)}`).join(", ")}`);
  }
}
await transcripts.stop();
await sandbox?.stop();
process.exit(0);
