// Proof that the suite can fail: each invariant has at least one planted defect in a copy of the protocol package, and the suite must
// turn red on it. A new invariant or rule comes with its mutation here.
//
//   node tests/worker-conformance/mutations.mjs [--seeds 10] [--only <name>]
import { execFile } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
  ['prompt-not-sent-again', 'I8', 'conversationReducer.mjs', 'if (!attached(s)) return;\n      fx.push(openFrame(s));\n      for (const p of s.prompts) if (!p.reported) fx.push(promptFrame(s, p));', 'if (!attached(s)) return;\n      fx.push(openFrame(s));'],
  ['checkpoint-forgotten', 'D1', 'workerCore.mjs', 'tx.dirty.add(`job:${key}`);\n    if (state', 'if (state.status !== "finishing") tx.dirty.add(`job:${key}`);\n    if (state'],
  ['step-not-resumed', 'D1', 'workerJobReducer.mjs', 'preparing: "prepare", launching: "launch", running: "observe"', 'preparing: "prepare", launching: "launch"'],
  ['no-reserve-for-results', 'D4', 'journal.mjs', 'const usesReserve = (type) => !type.startsWith("conv.") && type !== "worker.idle";', 'const usesReserve = () => false;'],
  ['busy-worker-never-acked', 'D3', 'coordinatorCore.mjs', 'if (l.applied >= ACK_AFTER_FRAMES) sendNow(workerId, draft("ack", {}));', 'return;'],
  ['tool-effect-repeated', 'D5', 'callLedger.mjs', 'if (row.readOnly) return', 'if (true) return'],
  ['message-into-an-ending-task', 'I8', 'workerCore.mjs', 'jobs.get(c.job)?.status === "running"', 'true'],
  ['message-not-called-back', 'D14', 'workerCore.mjs', 'messages?.stop.abort();', ''],
  ['lost-writes-not-reread', 'I9', 'coordinatorCore.mjs', 'if (lost) send(t, workerId, draft("conv.resync", { convId: c.id }));', ''],
  ['result-not-asked-again', 'I2', 'runReducer.mjs', 'if (reported.state === "retained") return "report";', ''],
  ['stop-becomes-failure', 'user intent', 'workerJobReducer.mjs', 'toFinishing(s, fx, ev, s.pending);\n  // accepted', 'toFinishing(s, fx, ev, { outcome: "failed", endCode: "engine-lost" });\n  // accepted'],
]

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { seeds: { type: 'string', default: '10' }, only: { type: 'string' } } })
  const run = dir => new Promise(resolve => {
    execFile(process.execPath, [join(ROOT, 'tests/worker-conformance/run.mjs'), '--seeds', values.seeds, '--bail'], { env: { ...process.env, MANTA_PROTOCOL_DIR: dir }, maxBuffer: 1 << 28, timeout: 600000 }, (error, stdout) =>
      resolve([...stdout.matchAll(/^(\S+): \d+ passed \/ [1-9]\d* failed$/gm)].map(m => m[1]).concat(error && !stdout.includes('failed') ? ['(crashed)'] : [])))
  })
  let missed = 0
  for (const [name, invariant, file, from, to] of MUTATIONS.filter(m => !values.only || m[0] === values.only)) {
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
  if (missed) { console.error(`${missed} planted defects were not caught`); process.exitCode = 1 }
}
