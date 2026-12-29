// Proof that the suite can fail: each invariant has at least one planted defect in a copy of the protocol package, and the suite must
// turn red on it. A new invariant or rule comes with its mutation here.
//
//   node tests/worker-conformance/mutations.mjs [--seeds 10] [--only <name>]
import { execFile } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const PACKAGE = join(ROOT, 'src/shared/workerProtocol')

// name, invariant, file, the line as it is, the defect
export const MUTATIONS = [
  ['stale-epoch-accepted', 'I1 I2', 'runReducer.mjs', 'if (b.epoch < s.epoch) {', 'if (false) {'],
  ['result-delivered-twice', 'I2', 'runReducer.mjs', 'if (f.type === "job.result" && s.status === "terminal") {', 'if (f.type === "job.result" && s.status === "terminal" && (s.resultDelivered = false, s.status = "running", false)) {'],
  ['duplicate-frame-applied', 'I3', 'ackTracker.mjs', 'if (seq <= last) return "duplicate";', 'if (seq <= last) return "apply";'],
  ['more-than-slots', 'I4', 'workerCore.mjs', 'respondToOffer(b, { free: free() })', 'respondToOffer(b, { free: 1 })'],
  ['final-part-dropped-on-compaction', 'I9', 'journal.mjs', '} else if (f.type === "conv.part" && !f.body.final) {\n      const superseded =', '} else if (f.type === "conv.part") {\n      const superseded = true ||'],
  ['undeclared-gap-applied', 'I3', 'ackTracker.mjs', 'if (prev <= last) {', 'if (true) {'],
  ['hole-not-declared', 'I9 liveness', 'journal.mjs', 'return prev < frame.seq - 1 ? { ...frame, prev } : frame;', 'return frame;'],
  ['foreign-worker-believed', 'D6', 'coordinatorCore.mjs', 'if (s === "foreign") {', 'if (false) {'],
  ['revoked-worker-welcome', 'I5', 'workerLinkReducer.mjs', 'if (s.status === "revoked") {', 'if (false) {'],
  ['started-run-offered-again', 'I6', 'runReducer.mjs', 'if (ev.reported) return;\n      if (s.status === "running") {', 'if (s.status === "running") s.status = "assigned";\n      if (s.status === "none") {'],
  ['short-cut-fails-the-run', 'I7', 'runReducer.mjs', 's.unreachableMs = (ev.remainingCeilingMs ?? 0) + UNREACHABLE_GRACE_MS;', 's.unreachableMs = 1;'],
  ['message-lost-in-a-crash', 'I8', 'conversationReducer.mjs', 's.prompts.filter((p) => !p.sent).forEach(prompt);', ''],
  ['prompt-not-sent-again', 'I8', 'conversationReducer.mjs', 'if (!attached(s)) return;\n      fx.push(openFrame(s));\n      sendOwed(s, fx);', 'if (!attached(s)) return;\n      fx.push(openFrame(s));\n      for (const a of s.asks) if (a.answered) fx.push(answerFrame(s, a));'],
  ['checkpoint-forgotten', 'D1', 'workerCore.mjs', 'tx.dirty.add(`job:${key}`);\n    if (state', 'if (state.status !== "finishing") tx.dirty.add(`job:${key}`);\n    if (state'],
  ['step-not-resumed', 'D1', 'workerJobReducer.mjs', 'preparing: "prepare", launching: "launch", running: "observe"', 'preparing: "prepare", launching: "launch"'],
  ['no-reserve-for-results', 'D4', 'journal.mjs', 'const usesReserve = (type) => !type.startsWith("conv.") && type !== "worker.idle";', 'const usesReserve = () => false;'],
  ['busy-worker-never-acked', 'D3', 'coordinatorCore.mjs', 'if (l.applied >= ACK_AFTER_FRAMES) sendNow(workerId, draft("ack", {}));', 'return;'],
  ['tool-effect-repeated', 'D5', 'callLedger.mjs', 'if (row.readOnly) return', 'if (true) return'],
  ['message-into-an-ending-task', 'I8', 'workerCore.mjs', 'jobs.get(c.job)?.status === "running"', 'true'],
  ['message-not-called-back', 'D14', 'workerCore.mjs', 'messages?.stop.abort();', ''],
  ['lost-writes-not-reread', 'I9', 'coordinatorCore.mjs', 'if (lost) send(t, workerId, draft("conv.resync", { convId: c.id }));', ''],
  ['result-not-asked-again', 'I2', 'runReducer.mjs', 'if (reported.state === "retained") return "report";', ''],
  // the review of 23 Dec 2026: 1 nothing stored that throws again
  ['bad-worker-sends-for-ever', 'D15', 'coordinatorCore.mjs', 'if (l.badAt === at) return', 'if (false) return'],
  ['bad-chunks-throw', 'D15', 'coordinatorCore.mjs', 'if (e instanceof BadPart && !tx) return bad(workerId, l, e.message);', ''],
  ['message-stored-unchecked', 'D15', 'coordinatorCore.mjs', 'must(draft("conv.prompt", { convId, ...args }));', ''],
  ['offer-stored-unchecked', 'D15', 'coordinatorCore.mjs', 'must(draft("offer", { jobId, attempt, epoch: 1, params }));', ''],
  ['result-text-uncut', 'D15', 'workerJobReducer.mjs', 'if (typeof text !== "string" || size(text) <= max) return text;', 'return text;'],
  ['saved-state-uncut', 'D15', 'workerJobReducer.mjs', '...(g.kept ? { kept: clipKept(g.kept) } : {}),', ''],
  ['nonsense-journalled', 'D15', 'workerCore.mjs', 'const wrong = unsendable(next);', 'const wrong = null;'],
  // 2, 3, 4
  ['replaced-machine-acts', 'D16', 'coordinatorCore.mjs', 'if (row.conv.workerId !== workerId || !["open", "busy"].includes(row.conv.status)) return false;\n    const run = row.runKey ? store.getRun(row.runKey) : null;', 'return true;\n    const run = null;'],
  ['old-round-acts', 'D16', 'coordinatorCore.mjs', 'b.run && runKey(b.run) === conv.runKey && b.run.epoch === run.epoch', 'true'],
  ['deleted-machine-lives', 'D16', 'workerLinkReducer.mjs', 's.status = "revoked";\n      s.timers = [];\n      fx.push({ ...evt', 's.status = "lost";\n      s.timers = [];\n      fx.push({ ...evt'],
  ['eras-mixed', 'D17', 'memStore.mjs', 'a.writer.era - b.writer.era || ', ''],
  ['child-not-announced-again', 'D17', 'workerCore.mjs', 'announce(tx, id); // a store that lost data', '// a store that lost data'],
  ['child-reads-from-the-parents-mark', 'D17', 'workerCore.mjs', 'deliver({ op: "resync", convId, after: c.through ?? -1 }, c.job)', 'deliver({ op: "resync", convId, after: convs.get(convId.split("/")[0])?.through ?? -1 }, c.job)'],
  // 5, 6, 7, 8, 10, 11
  ['unknown-frame-not-counted', 'D18', 'coordinatorCore.mjs', 'return Number.isInteger(f.seq) ? durable(workerId, l, f, "unread") : undefined;', 'return;'],
  ['unknown-code-refused', 'D18', 'frames.mjs', '  understand(parsed);\n', ''],
  ['empty-answer-refused', 'D5', 'frames.mjs', 'body: nullable(any)', 'body: any'],
  ['uncommitted-work-deleted', 'D16', 'runReducer.mjs', ' || git.uncommitted?.count !== 0', ''],
  ['pause-without-a-way-out', 'user intent', 'workerJobReducer.mjs', 'if (!LIMITS[ev.which] || !["preparing", "launching", "running", "pausing"]', 'if (!LIMITS[ev.which] || !["preparing", "launching", "running"]'],
  ['finished-turn-called-paused', 'user intent', 'workerJobReducer.mjs', 'if (!["preparing", "launching", "running", "pausing"].includes(s.status)) return;\n      toFinishing', 'if (!["preparing", "launching", "running"].includes(s.status)) return;\n      toFinishing'],
  ['reply-reference-skips-the-check', 'D6', 'coordinatorCore.mjs', 'if (f.re ? !(kind.rpc && kind.dir === "C2W") : kind.dir === "C2W") return bad', 'if (false) return bad'],
  ['deep-chunks-joined', 'D15', 'records.mjs', 'if (tooDeep(text, PART_DEPTH)) throw', 'if (false) throw'],
  ['revoke-lost-in-a-rollback', 'D16', 'coordinatorCore.mjs', 'for (const [id, link] of t.links) link ? memory.set(id, link) : memory.delete(id);', ''],
  ['unknown-method-revokes', 'D18', 'frames.mjs', '(draft && !CALL_METHODS', '(!CALL_METHODS'],
  ['big-event-sent', 'D15', 'workerCore.mjs', 'if (wrong) log("info", wrong.message);\n      else sendNow(d);', 'sendNow(d);'],
  ['seq-0-counted', 'D18', 'frames.mjs', 'const e = frame.seq === undefined ? null : seqError(frame);', 'const e = null;'],
  ['object-members-are-types', 'D18', 'frames.mjs', '  __proto__: null,', ''],
  ['deep-frame-read', 'D15', 'frames.mjs', 'if (tooDeep(text)) return bad', 'if (false) return bad'],
  ['unsafe-numbers-counted', 'D15', 'frames.mjs', 'Number.isSafeInteger(v) && v >= 1', 'Number.isInteger(v) && v >= 1'],
  ['forgotten-task-believed', 'D12', 'coordinatorCore.mjs', 'return !row ? "unknown" : Object.values(row.run.holders)', 'return !row || row.run.status === "queued" ? "unknown" : Object.values(row.run.holders)'],
  ['old-socket-deafens-the-new', 'D16', 'coordinatorCore.mjs', 'if (l?.conn === conn) hangUp(l);', 'if (l) hangUp(l);'],
  ['task-machine-takes-any-task', 'D16', 'coordinatorCore.mjs', 'if (jobId && jobId !== row.run.jobId) {', 'if (false) {'],
  // defects the reviewer planted and the suite had not seen
  ['call-ahead-of-its-frames', 'D5', 'coordinatorCore.mjs', 'if (l.tracker.ack() < b.afterSeq) return', 'if (false) return'],
  ['compaction-forgets-its-marks', 'D1', 'journal.mjs', 'the newest checkpoint.\n    await writeMeta();', 'the newest checkpoint.'],
  ['delivered-before-the-parent-took-it', 'I2', 'coordinatorCore.mjs', '.then(() => host.onResult({ key, ...r.row }))', '.then(() => (store.tx(() => store.markDelivered(key)), host.onResult({ key, ...r.row })))'],
  ['first-chunk-is-the-record', 'D13', 'workerCore.mjs', 'b.ordinal === 0 && b.final && (b.of ?? 1) === (b.chunk ?? 0) + 1', 'b.ordinal === 0 && b.final'],
  ['limit-ignored-while-preparing', 'user intent', 'workerJobReducer.mjs', 'if (!LIMITS[ev.which] || !["preparing", "launching",', 'if (!LIMITS[ev.which] || !["launching",'],
  ['stop-becomes-failure', 'user intent', 'workerJobReducer.mjs', 'toFinishing(s, fx, ev, s.pending);\n  // accepted', 'toFinishing(s, fx, ev, { outcome: "failed", endCode: "engine-lost" });\n  // accepted'],
]

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { seeds: { type: 'string', default: '10' }, only: { type: 'string' } } })
  const run = dir => new Promise(resolve => {
    execFile(process.execPath, [join(ROOT, 'tests/worker-conformance/run.mjs'), '--seeds', values.seeds, '--bail'], { env: { ...process.env, MANTA_PROTOCOL_DIR: dir }, maxBuffer: 1 << 28, timeout: 600000 }, (error, stdout) => {
      const red = [...stdout.matchAll(/^(\S+): \d+ passed \/ [1-9]\d* failed$/gm)].map(m => m[1])
      resolve(error && !red.length ? ['(crashed)'] : red)
    })
  })
  let missed = 0
  const todo = MUTATIONS.filter(m => !values.only || m[0] === values.only)
  const next = async () => { for (let m; (m = todo.shift());) await one(m) }
  async function one([name, invariant, file, from, to]) {
    const dir = mkdtempSync(join(tmpdir(), 'mantaui-mutant-'))
    try {
      cpSync(PACKAGE, dir, { recursive: true, filter: p => !p.endsWith('.test.mjs') })
      const text = readFileSync(join(dir, file), 'utf8')
      if (text.split(from).length !== 2) throw Error(`${name}: its line is in ${file} ${text.split(from).length - 1} times, expected once`)
      writeFileSync(join(dir, file), text.replace(from, () => to))
      const red = await run(dir)
      if (!red.length) missed++
      console.log(`${red.length ? 'caught' : 'MISSED'}  ${name} [${invariant}]  ${red.length} scenarios: ${red.slice(0, 4).join(', ')}`)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, next))
  if (missed) { console.error(`${missed} planted defects were not caught`); process.exitCode = 1 }
}
