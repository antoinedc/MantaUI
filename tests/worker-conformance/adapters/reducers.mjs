// The contract under test: the real coordinator core, worker cores and journal (src/shared/workerProtocol), a fake engine, a simulated
// clock and the seeded faulty wire. The daemon and the server add only I/O to these cores, so what holds here holds for them until U14
// runs the same scenarios on real processes.
//
// Everything `observations` return is recorded OUTSIDE both cores (on the wire, at the engine, at the parent), never read back from them.
import assert from 'node:assert/strict'
import { faultTransport } from '../harness/faultTransport.mjs'

export const capabilities = { realProcesses: false, pty: false, exec: false, opencode: true, wake: false, separateContainer: false, tools: true, provider: true, storeCopy: true }
const unsupported = () => { throw Error('real worker required (U14)') }
const ids = ({ jobId, attempt, epoch }) => ({ jobId, attempt, epoch })
const git = { branch: 'test', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), delivered: true, commits: 1 }
const build = { min: '1.0.0', max: '1.0.0' }
const LONG_TOOL_MS = 90000

// Load the package only when executing: `--list` needs no protocol. MANTA_PROTOCOL_DIR: the mutation runner's broken copy.
export async function create({ workers, slots, seed, capBytes, tied = {} }) {
  const p = await import(process.env.MANTA_PROTOCOL_DIR ? `${process.env.MANTA_PROTOCOL_DIR}/index.mjs` : '../../../src/shared/workerProtocol/index.mjs')
  const queue = [], trail = [], events = [], sent = [], journalled = [], applied = [], arrived = []
  const gaps = [], duplicates = [], attempts = [], results = [], accepted = [], received = [], exported = [], effects = []
  const fleet = new Map(), store = p.memStore(), targets = new Map(), last = new Map()
  const sessions = new Map(), scripts = new Map(), told = [], answers = [], positions = new Map()
  let translate = f => f, refusals = 0
  let now = 0, spawns = 0, C, cTimers, restored = false
  const onSpawn = () => { spawns++ }
  const record = (kind, data) => events.push({ ...data, kind, at: now })
  let order = 0
  function schedule(ms, fn) {
    const task = { at: now + ms, order: order++, fn }
    queue.push(task)
    queue.sort((a, b) => a.at - b.at || a.order - b.order)
    return task
  }
  const drop = task => { const i = queue.indexOf(task); if (i >= 0) queue.splice(i, 1) }
  const quiet = async () => { for (const w of fleet.values()) if (!w.dead) await w.core.settled(); await new Promise(r => setImmediate(r)) }
  async function pump(until, stop = () => false) {
    let steps = 0
    await quiet()
    while (queue.length && queue[0].at <= until && !stop()) {
      assert.ok(++steps < 20000, 'clock did not converge')
      const task = queue.shift()
      now = Math.max(now, task.at)
      try { await task.fn() } catch (e) {
        if (e.name !== 'CrashError' || ![...fleet.values()].some(w => w.dead)) throw e // a daemon whose disk died drops what it was doing
      }
      if (!task.light) await quiet()
    }
    if (Number.isFinite(until) && !stop()) now = until
  }
  const wire = faultTransport({ seed, schedule, onCut: id => {
    const w = fleet.get(id)
    w.offline = true
    w.core?.offline()
    C.disconnected(w.conn)
  } })
  const uid = p.createUlid({ now: () => now, random: wire.random })
  const timers = () => {
    const live = new Map()
    return {
      setTimer: (k, ms, fn) => { drop(live.get(k)); live.set(k, schedule(ms, () => { live.delete(k); return fn() })) },
      clearTimer: k => { drop(live.get(k)); live.delete(k) },
      clear: () => { for (const t of live.values()) drop(t) },
    }
  }
  const latest = id => attempts.findLast(a => a.jobId === id)
  const keyOf = id => p.runKey(latest(id))
  const runs = () => attempts.map(a => store.getRun(p.runKey(a))).filter(Boolean)

  function send(w, dir, f) {
    if (w.offline) return
    const decoded = p.decode(p.encode(dir === 'W2C' ? translate(f) : f), { requireAck: dir === 'C2W' })
    assert.ok(decoded.ok && decoded.frame, `${f.type}: ${decoded.error}`)
    const { conn } = w
    sent.push({ ...f, workerId: w.id, dir })
    if (f.type === 'offer') record('offer', { ...ids(f.body), workerId: w.id })
    if (dir === 'W2C' && p.isDurableType(f.type) && !journalled.some(j => j.workerId === w.id && j.seq === f.seq)) journalled.push({ ...f, workerId: w.id })
    const label = `${w.id}/${f.type}/${f.seq ?? f.ack ?? '-'}`
    trail.push(`${now}:>${label}`)
    wire.send(w.id, dir, f.type, async () => {
      trail.push(`${now}:<${label}`)
      if (dir === 'C2W') return w.dead ? undefined : w.core.onFrame(decoded.frame)
      if (p.isDurableType(f.type)) arrived.push({ ...f, workerId: w.id })
      const before = store.getWorker(w.id)?.applied ?? 0
      const dup = p.isDurableType(f.type) && f.seq <= before && JSON.stringify(store.dump())
      C.onFrame(conn, decoded.frame)
      if (dup && dup !== JSON.stringify(store.dump())) applied.push({ ...f, workerId: w.id })
      if (!p.isDurableType(f.type)) return
      const after = store.getWorker(w.id).applied
      if (after === f.seq && before < f.seq) applied.push({ ...f, workerId: w.id })
      else (f.seq <= before ? duplicates : gaps).push(f)
    })
  }

  function startCoordinator() {
    cTimers?.clear()
    cTimers = timers()
    C = p.createCoordinatorCore({
      store, now: () => now, ulid: uid, setTimer: cTimers.setTimer, clearTimer: cTimers.clearTimer, accept: build, kinds: ['local', 'freestyle-task'],
      desired: { build: '1.0.0', sha256: 'a'.repeat(64), url: 'https://example.invalid/build' },
      transmit: (id, f) => send(fleet.get(id), 'C2W', f),
      close: (id, code, reason) => {
        trail.push(`${now}:close ${id} ${code} ${reason}`)
        const w = fleet.get(id)
        if (w.offline) return
        wire.cut(id)
        if (code !== p.CLOSE.refused) schedule(1, () => connect(w)) // the daemon dials again
        else w.refused = true
      },
      log: (level, msg) => trail.push(`${now}:${level} ${msg}`),
      host: {
        pick: (workerId) => runs().filter(r => r.run.status === 'queued' && (targets.get(r.key) ?? workerId) === workerId && last.get(r.key) !== workerId).map(r => r.key),
        onPart: b => told.push({ type: 'conv.part', ...b }),
        onStatus: b => told.push({ type: 'conv.status', ...b }),
        onEvent: b => told.push({ type: 'conv.event', ...b }),
        onAsk: b => told.push({ type: 'conv.ask', ...b }),
        onChild: b => told.push({ type: 'conv.child', ...b }),
        onRun: (key, status) => { if (status === 'queued') schedule(0, place) }, // a run that comes back is placed at once, not at the next claim
        onResult: ({ key, ...r }) => {
          if (refusals > 0) { refusals--; throw Error('the parent is not there') }
          // the parent takes the same result again only after a restart, when nobody can know whether it had arrived
          const same = results.some(x => x.key === key && JSON.stringify({ ...r, key }) === JSON.stringify({ ...x.raw, key }))
          if (!same || !events.some(e => e.kind === 'restart')) results.push({ key, raw: r, ...r })
        },
        callTool: async c => { effects.push({ ...c, stored: store.parts(c.convId).length }); await new Promise(resolve => schedule(20, resolve)); if (c.path === '/api/empty') return { status: 204, body: undefined }; return { status: 200, body: { n: effects.length } } },
      },
    })
  }
  // the gateway's second hand; it stops when nothing else is left to happen, so the clock can come to rest
  let ticking = false
  function wakeTick() {
    if (ticking) return
    ticking = true
    schedule(1000, () => {
      ticking = false
      C.tick()
      if (queue.length) wakeTick()
    }).light = true
  }

  // ---- a worker: core + journal on a memory disk, and an engine that is its own process ----
  async function startWorker(w, engine) {
    w.timers?.clear()
    w.timers = timers()
    w.dead = false
    w.boot = (w.boot ?? 0) + 1
    w.journal = p.createJournal({ fs: w.fs, dir: '/journal', capBytes })
    await w.journal.load()
    const boot = w.boot
    w.core = p.createWorkerCore({
      journal: w.journal, slots, now: () => now, ulid: uid, setTimer: w.timers.setTimer, clearTimer: w.timers.clearTimer,
      identity: { workerId: w.id, kind: 'local', credMode: 'local', protocol: 1, build: '1.0.0', os: 'linux', arch: 'x64', opencode: { version: '1', records: 'opencode-2.0' } },
      transmit: f => { if (w.boot === boot) send(w, 'W2C', f) },
      fatal: e => { if (w.boot !== boot) return; w.dead = true; trail.push(`${now}:${w.id} died: ${e.message}`) },
      perform: a => { if (w.boot === boot) perform(w, a) },
    })
    await w.core.recover({ engine })
  }
  const runningOn = new Map()
  function perform(w, a) {
    const boot = w.boot
    // a step's promise ends with the step, or when it is told to stop
    const later = (ms, fn) => new Promise(done => {
      a.signal?.addEventListener('abort', done)
      schedule(ms, () => {
        done()
        return w.boot === boot && !w.dead && !a.signal?.aborted ? fn() : undefined
      })
    })
    const soon = () => 1 + Math.floor(wire.random() * 10)
    if (a.op === 'prompt') return later(1, async () => {
      const session = `${w.id}/${a.convId}`
      if (!w.engine.has(`${session}/${a.messageId}`)) { // the engine drops a message id it has
        w.engine.add(`${session}/${a.messageId}`)
        received.push({ convId: a.convId, messageId: a.messageId, text: a.parts[0].text, workerId: w.id, attachments: a.attachments })
        await producePart(a.convId, a.parts[0].text, true, a.messageId, undefined, 1, w.id)
      }
      await w.core.delivered(a.convId, { messageId: a.messageId })
    })
    if (a.op === 'answer') return later(1, () => {
      answers.push({ convId: a.convId, askId: a.askId, answer: a.answer })
      return w.core.delivered(a.convId, { askId: a.askId })
    })
    if (a.op === 'resync') return later(1, () => {
      // the daemon reads on only as fast as there is room; the clock must not wait for it
      void (async () => { for (const b of exported.filter(b => b.convId === a.convId && b.workerId === w.id && b.messageSeq > a.after)) await w.core.emit('conv.part', strip(b)) })().catch(() => {})
    })
    if (!a.step) return
    const key = p.jobKey(a), run = p.runKey(a), ceiling = a.params.limits.ceilingMs, script = scripts.get(a.jobId) ?? {}
    if (a.step === 'prepare') {
      if (!runningOn.has(run)) record('start', { ...ids(a), workerId: w.id, continuation: a.params.continuation })
      else if (runningOn.get(run) !== w.id) record('start', { ...ids(a), workerId: w.id })
      runningOn.set(run, w.id)
      if (script.prepareMs > ceiling) return later(ceiling, () => w.core.job(key, 'limit', { which: 'ceiling' }))
      return later(soon(), () => w.core.job(key, 'prepared'))
    }
    if (a.step === 'launch') return later(soon(), async () => {
      await w.core.job(key, 'launched')
      void perform(w, { ...a, step: 'observe' })
    })
    if (a.step === 'observe') return later(Math.min(ceiling, LONG_TOOL_MS), async () => {
      if (ceiling <= LONG_TOOL_MS) return w.core.job(key, 'limit', { which: 'ceiling' })
      const version = w.core.messageVersion(a.params.convId)
      if (!(await w.core.job(key, 'outcome', { outcome: 'done', version }))) perform(w, a)
    })
    if (a.step === 'abort') return later(soon(), () => w.core.job(key, 'aborted'))
    if (a.step === 'pauseAtBoundary') return later(soon(), () => w.core.job(key, script.pause ?? 'boundary', script.pause === 'limit' ? { which: 'ceiling' } : { outcome: 'done' }))
    if (a.step === 'finish') return later(soon(), async () => {
      await w.core.job(key, 'finished', { git: script.git ?? git, resultText: script.resultText ?? 'ok' })
      record('end', { ...ids(a), workerId: w.id })
    })
  }
  const strip = ({ workerId, ...body }) => body
  // the engine of each machine counts a session's records from 0
  function place0(workerId, convId) {
    const k = `${workerId}/${convId}`, n = positions.get(k) ?? 0
    positions.set(k, n + 1)
    return n
  }
  async function producePart(convId, text, final, messageId = uid(), partId = `${messageId}:${uid()}`, rev = 1, workerId = 'w1', { lost = false, firstChunkOnly = false } = {}) {
    const w = fleet.get(workerId)
    const body = { convId, sessionId: sessions.get(convId) ?? convId, messageId, messageSeq: place0(workerId, convId), partId, ordinal: 0, rev, final, part: { type: 'text', text } }
    exported.push({ ...body, workerId })
    if (lost) return body // the engine has it; the daemon dies before it has read it
    if (firstChunkOnly) return void w.core.emit('conv.part', p.chunkPart(body, 64)[0]).catch(() => {})
    // not awaited: with a full journal this lasts until the coordinator is back, and the engine's reader simply waits
    w.core.emit('conv.part', body).catch(() => {})
    return body
  }
  async function connect(w) {
    if (w.dead || !w.offline || w.refused) return
    w.offline = false
    wakeTick()
    w.oldConn = w.conn
    w.conn = C.connected(w.id)
    send(w, 'W2C', w.core.hello())
  }
  async function disconnect(id, ms) {
    wire.cut(id)
    schedule(ms, () => connect(fleet.get(id)))
  }
  async function kill(id, { engine = 'lost', midWrite = false } = {}) {
    const w = fleet.get(id)
    if (!midWrite) w.fs.crash()
    w.fs.restart()
    wire.cut(id)
    const held = Object.entries(w.core.jobs()).filter(([, j]) => p.holdsSlot(j))
    await startWorker(w, engine)
    for (const [k] of held) if (!Object.hasOwn(w.core.jobs(), k)) trail.push(`${now}:forgot ${k}`)
    schedule(1, () => connect(w))
  }
  async function restartCoordinator() {
    record('restart')
    for (const w of fleet.values()) wire.cut(w.id)
    startCoordinator()
    C.restore()
    for (const w of fleet.values()) schedule(1, () => connect(w))
  }
  async function submitJob({ workerId, ceilingMs = 180000, previous, workdir = {}, ...script } = {}) {
    const jobId = previous?.jobId ?? uid(), attempt = (previous?.attempt ?? 0) + 1
    if (!sessions.has(jobId)) sessions.set(jobId, `ses_${uid()}`)
    if (!previous) scripts.set(jobId, script)
    const params = { kind: 'job', convId: jobId, projectId: 'project', workdir: { source: 'bundle', branch: 'test', ...workdir }, credMode: 'local',
      session: { id: sessions.get(jobId), // the same on every machine: the hard case for the order of the history
        agent: 'dev', model: 'test', ruleset: 'job', prompt: { messageId: uid(), text: 'test' } },
      limits: { ceilingMs, stallMs: ceilingMs } }
    if (previous) params.continuation = { previousAttempt: previous.attempt, previousWorkerId: store.getRun(p.runKey(previous)).workerId, branchHeadSha: results.find(x => x.key === p.runKey(previous)).git?.headSha ?? null }
    const key = C.submit({ jobId, attempt, params })
    attempts.push({ jobId, attempt })
    if (workerId) targets.set(key, workerId)
    schedule(0, place)
    return jobId
  }
  const pushed = new Set()
  let placing = false
  /** The scheduler: also offers past the free slots (its view is always a little old); the worker must refuse. */
  function place() {
    wakeTick()
    for (const r of runs().filter(r => r.run.status === 'queued')) {
      const w = [...fleet.values()].find(w => !w.offline && C.linkState(w.id) === 'online' && (targets.get(r.key) ?? w.id) === w.id && (workers === 1 || last.get(r.key) !== w.id) &&
        runs().filter(x => x.run.workerId === w.id && x.run.status !== 'terminal').length < slots + (pushed.has(`${r.key}/${w.id}`) ? 0 : 1))
      if (!w) continue
      pushed.add(`${r.key}/${w.id}`)
      last.set(r.key, w.id)
      C.offer(r.key, w.id)
    }
    if (!placing && runs().some(r => r.run.status === 'queued')) {
      placing = true
      schedule(500, () => { placing = false; place() })
    }
  }
  async function reach(id, scope, expected) {
    const current = () => {
      const r = store.getRun(keyOf(id))
      if (scope === 'run') return r.run.status
      return fleet.get(r.workerId)?.core.jobs()[p.jobKey(r.run)]?.status
    }
    await pump(now + 3600000 * 3, () => current() === expected)
    assert.equal(current(), expected, `${scope} checkpoint ${expected}`)
  }
  async function openChat(convId) {
    if (store.getConv(convId)) return
    C.openConv({ convId, workerId: 'w1', sessionId: convId, projectId: 'project', workdir: { source: 'local', localPath: '/w' }, agent: 'dev', model: 'test', ruleset: 'job' })
  }

  startCoordinator()
  for (let i = 1; i <= workers; i++) {
    const w = { id: `w${i}`, fs: p.memFs(), engine: new Set(), offline: true }
    fleet.set(w.id, w)
    C.addWorker({ id: w.id, kind: 'local', jobId: tied[w.id] })
    await startWorker(w, 'alive')
    await connect(w)
  }
  await pump(now)
  const { channel } = await import('node:diagnostics_channel')
  const spawn = channel('child_process')
  spawn.subscribe(onSpawn)
  const byConv = rows => id => rows.filter(x => x.convId === id)
  return {
    capabilities, submitJob, producePart, restartCoordinator, disconnect, kill, reach,
    fault: wire.fault, advance: ms => { wakeTick(); return pump(now + ms) }, flush: () => pump(now),
    async settle() {
      const owed = () => runs().some(r => !results.some(x => x.key === r.key)) || [...fleet.values()].some(w => !w.refused && (w.offline || w.journal.pending().length || w.core.backlog()))
      for (let i = 0; i < 2000 && (i < 3 || owed()); i++) { wakeTick(); await pump(now + 5000) }
      assert.ok(!owed(), 'did not settle')
    },
    async prompt(convId, text, extra = {}) {
      await openChat(convId)
      const body = { messageId: uid(), parts: [{ type: 'text', text }], ...extra }
      C.conv(convId, 'prompt', body)
      accepted.push({ convId, ...body })
    },
    answer: (convId, askId, answer) => C.conv(convId, 'answer', { askId, answer }),
    child: (id, parent, sessionId) => fleet.get(id).core.child(parent, { sessionId, agent: 'explore', title: 'look' }).then(c => (sessions.set(c, sessionId), c)),
    /** A worker that doesn't use our core: the text goes on the wire as it is, with the next seq when it is durable. */
    async hostile(id, type, body, extra = {}) {
      const w = fleet.get(id)
      const r = p.decode(JSON.stringify({ v: 1, type, id: uid(), ...(p.isDurableType(type) ? { seq: store.getWorker(id).applied + 1 } : {}), body, ...extra }))
      if (r.ok) C.onFrame(w.conn, r.frame)
      else C.bad(w.conn, r.error)
    },
    /** Several of them in one transaction, as a busy link's queue. */
    hostileBatch(id, frames) {
      const seq = store.getWorker(id).applied
      C.onFrames(fleet.get(id).conn, frames.map(([type, body, n, prev]) => p.decode(JSON.stringify({ v: 1, type, id: uid(), seq: seq + n, ...(prev === undefined ? {} : { prev: seq + prev }), body })).frame))
    },
    event: (id, convId, event) => fleet.get(id).core.event(convId, event),
    watch: (id, convId) => C.watch(id, [convId]),
    translate: fn => { translate = fn },
    refuseResults: n => { refusals = n },
    lateClose: id => C.disconnected(fleet.get(id).oldConn),
    retarget: (id, workerId) => { targets.set(keyOf(id), workerId); last.delete(keyOf(id)); place() },
    waiting: id => C.waitingMessages(id), attachments: id => C.attachments(keyOf(id)),
    workLeftOn: p.workLeftOn, told: type => told.filter(x => x.type === type), answers: () => answers,
    stop: async id => { record('asked', { jobId: id, outcome: 'stopped' }); C.command(keyOf(id), 'stop') },
    pause: async id => C.command(keyOf(id), 'pause'),
    continue: (id, workerId) => submitJob({ previous: latest(id), workerId }),
    compact: async id => { await fleet.get(id).core.settled(); await fleet.get(id).journal.compact() },
    // a durable report of an attempt the worker was once offered, as if it had worked on it all along
    injectResult: (offer, outcome, workerId = offer.workerId) => fleet.get(workerId).core.emit('job.result', { ...ids(offer.body), outcome, endCode: 'completed', resultText: 'old', git, at: now }),
    async revoke(id) {
      record('revoke', { workerId: id })
      C.worker(id, 'revoke')
    },
    async probe(id) {
      const w = fleet.get(id)
      w.refused = false
      w.offline = true
      const start = sent.length
      await connect(w)
      await pump(now)
      const refusal = sent.slice(start).find(f => f.workerId === id && f.type === 'refuse')
      if (refusal) record('refused', { workerId: id })
      return refusal?.body.reason
    },
    async killOpencode(id) {
      const w = fleet.get(id)
      for (const k of Object.keys(w.core.jobs())) await w.core.job(k, 'opencodeLost')
    },
    armCrash: (id, writes) => fleet.get(id).fs.armCrash(writes),
    isDead: id => fleet.get(id).dead,
    machineGone: async id => { const w = fleet.get(id); w.refused = true; record('gone', { workerId: id }); wire.cut(id); C.worker(id, 'gone', { reason: 'machine deleted' }) },
    toolCall: (id, call) => fleet.get(id).core.toolCall({ method: 'POST', path: '/api/progress', ...call }),
    say: (id, type, body) => fleet.get(id).core.emit(type, body),
    toolEffects: () => effects,
    copyStore: () => store.dump(),
    async restoreStore(copy) { restored = true; store.load(copy); await restartCoordinator() },
    backlog: id => fleet.get(id).core.backlog(),
    pendingFrames: id => fleet.get(id).journal.pending().length,
    openPty: unsupported, ptyWrite: unsupported, ptyRead: unsupported, exec: unsupported,
    linkState: id => C.linkState(id), sent: type => sent.filter(f => f.type === type),
    trail: () => trail, events: () => events, starts: () => events.filter(e => e.kind === 'start'),
    gaps: () => gaps, duplicates: () => duplicates, journalled: () => {
      for (const w of fleet.values()) for (const f of w.journal.pending()) if (!journalled.some(j => j.workerId === w.id && j.seq === f.seq)) journalled.push({ ...f, workerId: w.id })
      return journalled
    }, appliedFrames: () => applied, storeRestored: () => restored,
    attempts: () => attempts, persistedRuns: () => runs().map(r => r.run), results: () => results,
    convIds: () => [...new Set([...accepted, ...exported].map(x => x.convId))],
    acceptedPrompts: byConv(accepted), promptsReceived: byConv(received), opencodeParts: id => byConv(exported)(id).map(strip),
    storedParts: id => store.parts(id), spawnCount: () => spawns,
    close: () => spawn.unsubscribe(onSpawn),
  }
}
