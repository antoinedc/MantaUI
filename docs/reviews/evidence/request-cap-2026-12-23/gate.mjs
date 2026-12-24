// Corpus gate for the request-cap fix (#294). Runs the real engine over a COPY of a request store with a scripted model, and prints a
// Markdown report. The given file is only read (VACUUM INTO a temporary folder, removed at the end). In every run the small chats are
// reset first: their last 10 messages and all their answers are unread again, so there is something to ask and compare.
// First run: the model answers "nothing". Then the failing model, over several seeds: 43% of message questions fail, as the real
// one's first tries do, and the others revise a recent request, make a new one or find nothing; time moves past the retries.
// Usage, from the repo root:
//   node --import ./scripts/testSandbox.mjs docs/reviews/evidence/request-cap-2026-12-23/gate.mjs <state.sqlite> [<main checkout>]
// With a checkout of main from before the fix (needs its own node_modules, a symlink will do), chats of 20 requests or fewer are
// also compared question by question against it.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const [source, mainRoot] = process.argv.slice(2);
if (!source) throw new Error("usage: gate.mjs <state.sqlite> [<main checkout>]");
const WINDOW = 50;
// Failing model: share of message questions that fail, and of the others that revise or make a request (owner review of #294).
const FAIL = 0.43, REVISE = 0.141, NEW = 0.251, SEEDS = [1, 2, 3, 4, 5, 6], ROUNDS = 8;

// Makes the last 10 messages and all answers of every chat of 20 requests or fewer unread again.
function resetSmallChats(db) {
  db.exec("PRAGMA foreign_keys=OFF");
  const small = db.prepare("SELECT e.id FROM enrollment e WHERE enabled=1 AND (SELECT count(*) FROM request r WHERE r.enrollment_id=e.id) BETWEEN 1 AND 20").all();
  for (const { id } of small) {
    for (const s of db.prepare("SELECT message_id FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id DESC LIMIT 10").all(id)) {
      db.prepare("UPDATE source SET classification=NULL,classification_hash=NULL WHERE message_id=?").run(s.message_id);
      db.prepare("DELETE FROM request_extraction WHERE kind='intent' AND source_id=?").run(s.message_id);
    }
    db.prepare("DELETE FROM request_extraction WHERE kind='answer' AND enrollment_id=?").run(id);
    db.prepare("DELETE FROM request_answer_context WHERE session_id IN (SELECT session_id FROM session_scope WHERE enrollment_id=?)").run(id);
  }
  db.exec("PRAGMA foreign_keys=ON");
}

async function run(root, seed = null) {
  const load = (file) => import(pathToFileURL(resolve(root, "src/server/requests", file)).href);
  const { createRequestsEngine } = await load("engine.mjs");
  const { createRequestStore } = await load("store.mjs");
  const dir = mkdtempSync(join(tmpdir(), "manta-gate-"));
  const path = join(dir, "state.sqlite");
  try {
    const live = new DatabaseSync(source, { readOnly: true });
    live.prepare("VACUUM INTO ?").run(path);
    live.close();
    const db = new DatabaseSync(path);
    const all = (sql, ...args) => db.prepare(sql).all(...args);
    // No OpenCode here: unfinished assistant messages can't be reread, so the copy forgets them.
    db.exec("DELETE FROM request_unfinished; UPDATE request_extraction SET attempts=0,next_at=0 WHERE done=0");
    resetSmallChats(db);
    const askedOf = new Map(all("SELECT message_id,created_at FROM source").map((r) => [r.message_id, r.created_at]));
    const savedLists = new Set(all("SELECT session_id||':'||message_id AS k FROM request_answer_context").map((r) => r.k));
    const lastRevision = Number(db.prepare("SELECT COALESCE(max(rowid),0) AS n FROM request_revision").get().n);
    let random = seed ?? 1, clock = Date.now(), failed = 0;
    const roll = () => (random = (random * 1103515245 + 12345) % 2147483648) / 2147483648;
    const now = () => clock++;
    const early = new Set();
    const chats = all("SELECT e.id,e.project_slug,(SELECT count(*) FROM request r WHERE r.enrollment_id=e.id) AS requests FROM enrollment e WHERE e.enabled=1");
    const askedAt = new Map(all("SELECT r.id,COALESCE((SELECT created_at FROM source WHERE message_id=json_extract(r.source_span,'$.userMessageId')),r.created_at) AS t FROM request r").map((r) => [r.id, r.t]));
    const done = new Set(all("SELECT kind||':'||source_id AS k FROM request_extraction WHERE done=1").map((r) => r.k));
    const unread = () => new Map(chats.map((c) => [c.id, all("SELECT classification FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id DESC LIMIT ?", c.id, WINDOW).filter((s) => s.classification === null).length]));
    const unreadBefore = unread();
    const olderUnread = Number(db.prepare("SELECT count(*) AS n FROM source WHERE state='delivered' AND classification IS NULL").get().n) - [...unreadBefore.values()].reduce((a, b) => a + b, 0);
    const owner = new Map(all("SELECT session_id,enrollment_id FROM session_scope").map((r) => [r.session_id, r.enrollment_id]));
    const questions = [], warnings = [];
    const store = createRequestStore({ path, now });
    const projects = [...new Set(chats.map((c) => c.project_slug))].slice(0, 50).map((slug) => ({ slug, name: slug, brief: "" }));
    const engine = createRequestsEngine({
      store, now, warn: (...a) => warnings.push(a.join(" ")), classifySession: async () => "led", listProjects: async () => projects,
      oc: { listMessagesSince: async () => ({ messages: [], records: [], hasMore: false }), getMessage: async () => null },
      resolveWriter: async () => ({ providerID: "gate", modelID: "nothing" }),
      generate: async ({ instruction }) => {
        const packet = JSON.parse(instruction.slice(instruction.indexOf("\nPACKET=") + 8));
        const kind = packet.source.userMessageId ? "intent" : "answer";
        questions.push({ kind, id: packet.source.userMessageId ?? packet.source.messageId, chat: owner.get(packet.source.sessionId), packet, bytes: Buffer.byteLength(instruction) });
        if (kind === "answer") {
          // Early: a message of the window written before the answer finished is still unread. Lists saved before don't wait.
          const at = Math.max(...packet.source.parts.map((p) => p.completedAt)), key = `${packet.source.sessionId}:${packet.source.messageId}`;
          if (!savedLists.has(key) && all("SELECT created_at,classification FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id DESC LIMIT ?", owner.get(packet.source.sessionId), WINDOW).some((s) => s.classification === null && s.created_at <= at)) early.add(key);
          return JSON.stringify({ v: 1, answers: [], unassignedReceiptIds: [] });
        }
        if (seed === null) return JSON.stringify({ v: 1, intents: [] });
        if (roll() < FAIL) { failed++; throw new Error("timeout"); }
        const text = packet.source.text, r = roll(), one = { span: { start: 0, end: text.length, quote: text }, reason: "gate", resolvesIntakeId: null, title: "gate" };
        if (r < REVISE && packet.candidates.length) {
          const recent = all(`SELECT id FROM request WHERE id IN (${packet.candidates.map(() => "?").join()}) ORDER BY updated_at DESC`, ...packet.candidates.map((c) => c.request.requestId));
          return JSON.stringify({ v: 1, intents: [{ ...one, kind: "revise", requestId: recent[Math.min(recent.length - 1, Math.floor(-Math.log(1 - roll()) * 3))].id }] });
        }
        return JSON.stringify({ v: 1, intents: r < REVISE + NEW ? [{ ...one, kind: "new", requestId: null }] : [] });
      },
    });
    const sessions = store.sessions();
    for (let round = 0; round < (seed === null ? 1 : ROUNDS); round++) {
      await Promise.all(sessions.map((s) => engine.observeRaw({ type: "session.step.ended", data: { sessionID: s.sessionId } })));
      await engine.idle();
      clock += 400_000;
    }
    engine.stop();
    const errors = sessions.map((s) => store.enrollment(s.sessionId)).filter((e) => e.tracking.state === "error");
    const unreadAfter = unread();
    // Older text over newer: a revision made by this run from a message written before the previous revision's.
    let overwrites = 0, previous = null;
    for (const r of all("SELECT rowid AS rid,request_id,json_extract(source_span,'$.userMessageId') AS message FROM request_revision ORDER BY request_id,revision")) {
      if (previous?.request_id === r.request_id && r.rid > lastRevision && askedOf.get(r.message) < askedOf.get(previous.message)) overwrites++;
      previous = r;
    }
    store.close();
    db.close();
    return { chats, questions, warnings, errors, askedAt, askedOf, done, unreadBefore, unreadAfter, olderUnread, overwrites, early: early.size, failed };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const after = await run(process.cwd());
const before = mainRoot ? await run(mainRoot) : null;
const later = (q) => {
  const at = q.kind === "intent" ? q.packet.source.createdAt : Math.max(...q.packet.source.parts.map((p) => p.completedAt));
  return (q.packet.candidates ?? q.packet.requests).filter((r) => after.askedAt.get(r.request.requestId) > at).length;
};
console.log("# Corpus gate, request cap (#294)\n");
console.log("| Chat | Requests | Unread in window, before | after | Messages asked | Answers asked | Asked again | Offered a later request |");
console.log("|---|---|---|---|---|---|---|---|");
for (const c of [...after.chats].sort((a, b) => b.requests - a.requests)) {
  const mine = after.questions.filter((q) => q.chat === c.id), n = (kind) => mine.filter((q) => q.kind === kind).length;
  console.log(`| ${c.id.slice(-6)} | ${c.requests} | ${after.unreadBefore.get(c.id)} | ${after.unreadAfter.get(c.id)} | ${n("intent")} | ${n("answer")} | ${mine.filter((q) => after.done.has(`${q.kind}:${q.id}`)).length} | ${mine.filter(later).length} |`);
}
const count = (kind, over) => after.questions.filter((q) => q.kind === kind && after.chats.some((c) => c.id === q.chat && c.requests > 20 === over)).length;
console.log(`\n- Chats over 20 requests: ${count("intent", true)} messages, ${count("answer", true)} answers asked (expected: about 300, at most 555).`);
console.log(`- Chats of 20 or fewer: ${count("intent", false)} messages, ${count("answer", false)} answers asked.`);
console.log(`- Prompt bytes in all: ${after.questions.reduce((a, q) => a + q.bytes, 0)}. Older unread messages left alone: ${after.olderUnread}.`);
console.log(`- Chats left in error: ${after.errors.length}${after.errors.map((e) => `\n  - ${e.id.slice(-6)}: ${e.tracking.message}`).join("")}`);
console.log(`- Warnings: ${after.warnings.length}${after.warnings.slice(0, 30).map((w) => `\n  - ${w}`).join("")}`);
if (before) {
  const small = new Set(after.chats.filter((c) => c.requests <= 20).map((c) => c.id));
  const bare = ({ inputHash: _hash, ...p }) => p;
  const key = (q) => `${q.kind}:${q.chat}:${q.id}`;
  const theirs = new Map(before.questions.filter((q) => small.has(q.chat)).map((q) => [key(q), q]));
  const differing = [];
  for (const q of after.questions.filter((q) => small.has(q.chat))) {
    const old = theirs.get(key(q));
    theirs.delete(key(q));
    if (!old) differing.push(`${key(q)}: not asked by main`);
    else if (!isDeepStrictEqual(bare(q.packet), bare(old.packet))) {
      // Explained only if main's question, without what was made or asked after T, is exactly this one.
      const at = q.kind === "intent" ? q.packet.source.createdAt : Math.max(...q.packet.source.parts.map((p) => p.completedAt));
      const list = q.kind === "intent" ? "candidates" : "requests";
      const then = bare(old.packet);
      then[list] = then[list].filter((r) => after.askedAt.get(r.request.requestId) <= at);
      if (then.pendingClarifications) then.pendingClarifications = then.pendingClarifications.filter((c) => after.askedOf.get(c.sourceSpan.userMessageId) <= at);
      differing.push(`${key(q)}: ${isDeepStrictEqual(bare(q.packet), then) ? "only later requests or clarifications left out" : "UNEXPLAINED difference"}`);
    }
  }
  differing.push(...[...theirs.keys()].map((k) => `${k}: asked by main only`));
  console.log(`- Chats of 20 or fewer, questions differing from main: ${differing.length}${differing.map((d) => `\n  - ${d}`).join("")}`);
}

console.log(`\n## Failing model (${FAIL * 100}% of message questions fail)\n`);
console.log("| Seed | Failed tries | Message questions, retries included | Answers asked | Older text over newer | Answers asked early | Unread left | Chats in error |");
console.log("|---|---|---|---|---|---|---|---|");
for (const seed of SEEDS) {
  const r = await run(process.cwd(), seed), n = (kind) => r.questions.filter((q) => q.kind === kind).length;
  console.log(`| ${seed} | ${r.failed} | ${n("intent")} | ${n("answer")} | ${r.overwrites} | ${r.early} | ${[...r.unreadAfter.values()].reduce((a, b) => a + b, 0)} | ${r.errors.length} |`);
}
