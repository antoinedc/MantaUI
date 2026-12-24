// Corpus gate for the request-cap fix (#294). Runs the real engine over a COPY of a request store with a scripted model that answers
// "nothing", and prints a Markdown report. The given file is only read (VACUUM INTO a temporary folder, removed at the end).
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

async function run(root) {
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
    const chats = all("SELECT e.id,e.project_slug,(SELECT count(*) FROM request r WHERE r.enrollment_id=e.id) AS requests FROM enrollment e WHERE e.enabled=1");
    const askedAt = new Map(all("SELECT r.id,COALESCE((SELECT created_at FROM source WHERE message_id=json_extract(r.source_span,'$.userMessageId')),r.created_at) AS t FROM request r").map((r) => [r.id, r.t]));
    const done = new Set(all("SELECT kind||':'||source_id AS k FROM request_extraction WHERE done=1").map((r) => r.k));
    const unread = () => new Map(chats.map((c) => [c.id, all("SELECT classification FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id DESC LIMIT ?", c.id, WINDOW).filter((s) => s.classification === null).length]));
    const unreadBefore = unread();
    const olderUnread = Number(db.prepare("SELECT count(*) AS n FROM source WHERE state='delivered' AND classification IS NULL").get().n) - [...unreadBefore.values()].reduce((a, b) => a + b, 0);
    const owner = new Map(all("SELECT session_id,enrollment_id FROM session_scope").map((r) => [r.session_id, r.enrollment_id]));
    const questions = [], warnings = [];
    const store = createRequestStore({ path });
    const projects = [...new Set(chats.map((c) => c.project_slug))].slice(0, 50).map((slug) => ({ slug, name: slug, brief: "" }));
    const engine = createRequestsEngine({
      store, warn: (...a) => warnings.push(a.join(" ")), classifySession: async () => "led", listProjects: async () => projects,
      oc: { listMessagesSince: async () => ({ messages: [], records: [], hasMore: false }), getMessage: async () => null },
      resolveWriter: async () => ({ providerID: "gate", modelID: "nothing" }),
      generate: async ({ instruction }) => {
        const packet = JSON.parse(instruction.slice(instruction.indexOf("\nPACKET=") + 8));
        const kind = packet.source.userMessageId ? "intent" : "answer";
        questions.push({ kind, id: packet.source.userMessageId ?? packet.source.messageId, chat: owner.get(packet.source.sessionId), packet, bytes: Buffer.byteLength(instruction) });
        return JSON.stringify(kind === "intent" ? { v: 1, intents: [] } : { v: 1, answers: [], unassignedReceiptIds: [] });
      },
    });
    const sessions = store.sessions();
    await Promise.all(sessions.map((s) => engine.observeRaw({ type: "session.step.ended", data: { sessionID: s.sessionId } })));
    await engine.idle();
    engine.stop();
    const errors = sessions.map((s) => store.enrollment(s.sessionId)).filter((e) => e.tracking.state === "error");
    const unreadAfter = unread();
    store.close();
    db.close();
    return { chats, questions, warnings, errors, askedAt, done, unreadBefore, unreadAfter, olderUnread };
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
      const ids = (p) => new Set((p.candidates ?? p.requests).map((r) => r.request.requestId));
      const dropped = [...ids(old.packet)].filter((id) => !ids(q.packet).has(id));
      const at = q.kind === "intent" ? q.packet.source.createdAt : Math.max(...q.packet.source.parts.map((p) => p.completedAt));
      const onlyLater = dropped.length && dropped.every((id) => after.askedAt.get(id) > at) && [...ids(q.packet)].every((id) => ids(old.packet).has(id));
      differing.push(`${key(q)}: ${onlyLater ? `${dropped.length} later request(s) left out` : "UNEXPLAINED difference"}`);
    }
  }
  differing.push(...[...theirs.keys()].map((k) => `${k}: asked by main only`));
  console.log(`- Chats of 20 or fewer, questions differing from main: ${differing.length}${differing.map((d) => `\n  - ${d}`).join("")}`);
}
