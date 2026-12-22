import assert from 'node:assert/strict'
import { faultTransport } from '../harness/faultTransport.mjs'

export const capabilities = { realProcesses: false, pty: false, exec: false, opencode: false, wake: false, separateContainer: false }
const unsupported = () => { throw Error('real worker required (U14)') }
const cmd = (name, args) => ({ kind: 'cmd', name, ...args })
const incoming = frame => ({ kind: 'frame', frame })
const ids = ({ jobId, attempt, epoch }) => ({ jobId, attempt, epoch })
const git = { branch: 'test', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), pushed: true, commits: 1 }

// Only load U1 when executing, so the catalogue is available before contract freeze.
export async function create({ workers, slots, seed, capBytes }) {
  const p = await import('../../../src/shared/workerProtocol/index.mjs')
  const queue = [], trail = [], events = [], sent = [], journalled = [], applied = []
  const gaps = [], duplicates = [], attempts = [], results = [], accepted = [], received = [], exported = []
  const fleet = new Map(), runs = new Map(), chats = new Map(), store = new Map()
  let now = 0, spawns = 0
  const onSpawn = () => { spawns++ }
  const record = (kind, data) => events.push({ ...data, kind, at: now })
  function schedule(ms, fn) {
    queue.push({ at: now + ms, fn })
    queue.sort((a, b) => a.at - b.at)
  }
  async function pump(until, stop = () => false) {
    let steps = 0
    while (queue.length && queue[0].at <= until && !stop()) {
      assert.ok(++steps < 5000, 'clock did not converge')
      const task = queue.shift()
      now = task.at
      await task.fn()
    }
    if (Number.isFinite(until)) now = until
  }
  const wire = faultTransport({ seed, schedule, onCut: id => { fleet.get(id).offline = true } })
  const uid = p.createUlid({ now: () => now, random: wire.random })
  const frame = (type, body) => ({ type, body, v: 1, id: uid() })
  const allRuns = () => [...runs.values()]
  const latest = id => allRuns().findLast(r => r.jobId === id)
  const runKey = b => `${b.jobId}:${b.attempt}`
  const jobKey = b => `${runKey(b)}:${b.epoch}`
  const status = m => m?.state.status
  const machine = (reduce, state) => ({ reduce, state, timers: new Map() })

  async function step(m, event, w) {
    const result = m.reduce(m.state, { workerId: w.id, now, ...event })
    m.state = result.state
    await apply(m, result.effects, w)
  }
  async function apply(m, effects, w) {
    for (const effect of effects) {
      if (effect.send) {
        const packet = p.stamp(effect.send, { id: uid() })
        if (p.isDurableType(packet.type)) {
          const seq = await append(w, packet)
          // The journal, not the pure reducer, assigns the result sequence.
          if (packet.type === 'job.result') await step(m, cmd('journaled', { frameType: packet.type, seq }), w)
        } else send(w, 'C2W', packet)
      } else if (effect.toOpencode?.op === 'prompt') {
        const b = effect.toOpencode
        received.push({ ...b, text: b.parts[0].text })
        await producePart(b.convId, b.parts[0].text, true, b.messageId)
      } else if (effect.deliverResult) results.push({ jobId: m.jobId, attempt: m.attempt, ...effect.deliverResult })
      else if (effect.setTimer) {
        const { name, ms } = effect.setTimer
        m.timers.set(name, effect)
        schedule(ms, async () => {
          if (m.timers.get(name) !== effect) return
          await step(m, { kind: 'timer', name }, w)
          if (status(m) === 'queued') schedule(0, place)
        })
      } else if (effect.clearTimer) m.timers.delete(effect.clearTimer)
      else trail.push(`${now}:${Object.keys(effect)[0]}`)
    }
  }

  function send(w, dir, f) {
    if (w.offline) return
    const packet = dir === 'C2W' ? { ...f, ack: w.ack.ack() } : f
    const decoded = p.decode(p.encode(packet), { requireAck: dir === 'C2W' })
    assert.ok(decoded.ok && decoded.frame, `${packet.type}: ${decoded.error}`)
    const entry = { ...packet, workerId: w.id, dir }
    sent.push(entry)
    if (packet.type === 'offer') record('offer', { ...ids(packet.body), workerId: w.id })
    const label = `${w.id}/${packet.type}/${packet.seq ?? packet.ack ?? '-'}`
    trail.push(`${now}:>${label}`)
    wire.send(w.id, dir, packet.type, () => {
      trail.push(`${now}:<${label}`)
      return dir === 'W2C' ? coordinator(w, decoded.frame) : worker(w, decoded.frame)
    })
  }
  async function append(w, f) {
    const seq = await w.journal.append(f)
    const packet = { ...f, seq }
    journalled.push({ ...packet, workerId: w.id })
    send(w, 'W2C', packet)
    return seq
  }
  async function coordinator(w, f) {
    const b = f.body
    await step(w.link, incoming(f), w)
    if (f.type === 'hello') {
      if (status(w.link) !== 'online') return
      const reconcile = b.runs.map(entry => ({ ...ids(entry),
        action: p.reconcileAction(runs.get(runKey(entry)).state, entry) }))
      send(w, 'C2W', frame('welcome', { ack: w.ack.ack(), serverTime: now, reconcile,
        timers: p.TIMERS, accept: { min: '1.0.0', max: '1.0.0' },
        desired: { build: '1.0.0', sha256: 'a'.repeat(64), url: 'https://example.invalid/build' } }))
      for (const r of allRuns().filter(r => r.workerId === w.id)) {
        await step(r, cmd('workerReachable'), w)
        const reported = b.runs.some(entry => jobKey(entry) === jobKey(r.state))
        await step(r, cmd('helloReport', { reported }), w)
        await step(r, cmd('resync'), w)
      }
      for (const c of chats.values()) if (c.state.workerId === w.id) await step(c, cmd('resync'), w)
      await place()
      return
    }
    const decision = w.ack.offer(f.seq)
    if (decision === 'gap') return gaps.push(f)
    if (decision === 'duplicate') return duplicates.push(f)
    assert.equal(decision, 'apply')
    applied.push({ ...f, workerId: w.id })
    if (b.jobId) {
      const r = runs.get(runKey(b))
      await step(r, incoming(f), w)
      if (status(r) === 'terminal') schedule(0, place)
    } else if (b.convId) {
      await step(chats.get(b.convId), incoming(f), w)
      if (f.type === 'conv.part') store.set(b.partId, b)
    }
    send(w, 'C2W', frame('pong', { t: now }))
  }
  async function worker(w, f) {
    await w.journal.trim(f.ack)
    w.lastAck = Math.max(w.lastAck, f.ack)
    // Backpressure: retry only rejected appends from the independent worker
    // export after trim. Never reconstruct a frame lost by compaction.
    if (w.id === 'w1' && !w.journal.pending().length) {
      for (const body of exported.filter(part => deferred.has(part.partId))) {
        await append(w, frame('conv.part', body))
        deferred.delete(body.partId)
      }
    }
    for (const j of w.jobs.values()) {
      if (status(j) === 'reported') await step(j, cmd('ack', { ack: f.ack }), w)
    }
    const b = f.body
    if (f.type === 'welcome') {
      for (const packet of w.journal.pending()) send(w, 'W2C', packet)
      for (const j of w.jobs.values()) {
        const before = status(j)
        await step(j, incoming(f), w)
        if (before !== status(j)) drive(w, j)
      }
      return
    }
    if (b.convId) {
      if (!w.convs.has(b.convId)) w.convs.set(b.convId, machine(p.reduceWorkerConv, p.initialWorkerConv(b)))
      return step(w.convs.get(b.convId), incoming(f), w)
    }
    if (!b.jobId) return
    const key = jobKey(b)
    if (!w.jobs.has(key) && f.type === 'offer') {
      const free = slots - [...w.jobs.values()].filter(j => p.holdsSlot(j.state)).length
      const { state, effects } = p.respondToOffer(b, { free })
      const job = machine(p.reduceJob, state)
      if (state) w.jobs.set(key, Object.assign(job, ids(b), { params: b.params }))
      return apply(job, effects, w)
    }
    const j = w.jobs.get(key)
    if (!j) return
    const before = status(j)
    await step(j, incoming(f), w)
    if (before !== status(j)) drive(w, j)
  }

  // Simulate external work completing, not its state transitions. A long tool
  // call leaves time for the dead-link and offline-cancellation scenarios.
  function drive(w, j) {
    const phase = status(j)
    if (phase === 'preparing') record('start', { ...ids(j), workerId: w.id, continuation: j.params.continuation })
    if (phase === 'reported') {
      record('end', { ...ids(j), workerId: w.id })
    }
    const ceiling = j.params.limits.ceilingMs
    const next = {
      preparing: cmd('prepared'), launching: cmd('launched'),
      running: ceiling <= 90000 ? cmd('limit', { which: 'ceiling' }) : cmd('outcome', { outcome: 'done' }),
      pausing: cmd('boundary'), stopping: cmd('aborted'), finishing: cmd('finished', { git, resultText: 'ok' }),
    }[phase]
    if (!next) return
    schedule(phase === 'running' ? Math.min(ceiling, 90000) : 1 + Math.floor(wire.random() * 10), async () => {
      if (w.jobs.get(jobKey(j)) !== j || status(j) !== phase) return
      await step(j, next, w)
      assert.notEqual(status(j), phase, `worker ignored ${next.name}`)
      drive(w, j)
    })
  }
  async function place() {
    // Race one extra offer against an outstanding claim. The worker must
    // decline when full; retry queued jobs only after a slot frees up.
    for (const r of allRuns().filter(r => status(r) === 'queued')) {
      const w = [...fleet.values()].find(x => !x.offline && status(x.link) === 'online' &&
        (!r.target || x.id === r.target) && (workers === 1 || r.workerId !== x.id) &&
        allRuns().filter(a => a.workerId === x.id && !['queued', 'terminal'].includes(status(a))).length <= slots)
      if (!w) continue
      r.workerId = w.id
      await step(r, cmd('offer', { workerId: w.id, params: r.params }), w)
    }
  }
  function submitJob({ workerId, ceilingMs = 180000, previous } = {}) {
    const jobId = previous?.jobId ?? uid(), attempt = (previous?.attempt ?? 0) + 1
    const params = { kind: 'job', convId: jobId, project: 'project', workdir: { branch: 'test' }, credMode: 'local',
      session: { id: uid(), agent: 'dev', model: 'test', ruleset: 'job', prompt: { messageId: uid(), text: 'test' } },
      limits: { ceilingMs, stallMs: ceilingMs } }
    if (previous) params.continuation = { previousAttempt: previous.attempt, previousWorkerId: previous.workerId,
      branchHeadSha: results.find(x => runKey(x) === runKey(previous)).git.headSha }
    const key = { jobId, attempt }
    attempts.push(key)
    runs.set(runKey(key), { ...machine(p.reduceRun, p.initialRun(key)), ...key, params, created: now, target: workerId })
    schedule(0, place)
    return jobId
  }
  const deferred = new Set()
  async function producePart(convId, text, final, messageId = uid(), partId = uid(), rev = 1) {
    const body = { convId, sessionId: convId, messageId, partId, rev, final, part: { type: 'text', text } }
    exported.push(structuredClone(body))
    try {
      await append(fleet.get('w1'), frame('conv.part', body))
    } catch (error) {
      if (error instanceof p.JournalFull && final) deferred.add(partId)
      throw error
    }
    return body
  }
  async function prompt(convId, text) {
    const w = fleet.get('w1')
    if (!chats.has(convId)) {
      chats.set(convId, machine(p.reduceConv, p.initialConv({ convId, workerId: w.id, sessionId: convId,
        projectId: 'project', workdir: { branch: 'test' }, agent: 'dev', model: 'test', ruleset: 'job' })))
      await step(chats.get(convId), cmd('resync'), w)
    }
    const body = { convId, messageId: uid(), parts: [{ type: 'text', text }] }
    accepted.push(body)
    await step(chats.get(convId), cmd('prompt', body), w)
  }
  async function load(w) {
    w.journal = p.createJournal({ fs: w.fs, dir: '/journal', capBytes })
    await w.journal.load()
  }
  async function connect(w) {
    w.offline = false
    const hello = frame('hello', { workerId: w.id, kind: 'local', credMode: 'local', protocol: 1,
      build: '1.0.0', os: 'linux', arch: 'x64', capacity: { slots, ptys: 0 }, opencode: { version: '1' },
      lastAck: w.lastAck, runs: [...w.jobs.values()].map(j => p.helloEntry(j.state)).filter(Boolean), convs: [], ptys: [] })
    assert.ok(p.checkHello(hello.body, { protocol: 1, accept: { min: '1.0.0', max: '1.0.0' } }).ok)
    send(w, 'W2C', hello)
  }
  function disconnect(id, ms) {
    const w = fleet.get(id)
    wire.cut(id)
    schedule(45000, async () => {
      if (!w.offline) return
      await step(w.link, { kind: 'tick', now }, w)
      if (status(w.link) === 'unreachable') {
        for (const r of allRuns().filter(r => r.workerId === id)) {
          await step(r, cmd('workerUnreachable', { remainingCeilingMs: Math.max(0, r.params.limits.ceilingMs - now + r.created) }), w)
        }
      }
    })
    schedule(ms, () => connect(w))
  }
  async function kill(id) {
    const w = fleet.get(id)
    wire.cut(id)
    const pending = [...w.jobs.values()].filter(j => !['gone', 'discarded'].includes(status(j)))
    w.convs.clear()
    w.jobs.clear()
    await load(w)
    for (const j of pending) {
      j.timers.clear()
      const restored = { ...j, state: structuredClone(j.state), timers: new Map() }
      w.jobs.set(jobKey(j), restored)
      if (!['reported', 'retained', 'accepted'].includes(status(restored))) {
        // Lost execution is cut off; a checkpointed finish can resume the push.
        if (status(restored) !== 'finishing') await step(restored, cmd('opencodeLost'), w)
        assert.equal(status(restored), 'finishing')
        drive(w, restored)
      }
    }
    schedule(1, () => connect(w))
  }
  async function restartCoordinator() {
    record('restart')
    for (const m of [...runs.values(), ...chats.values()]) {
      m.state = structuredClone(m.state)
      m.timers.clear()
    }
    for (const [id, part] of store) store.set(id, structuredClone(part))
    for (const w of fleet.values()) {
      wire.cut(w.id)
      w.ack = p.createAckTracker(w.ack.ack())
      await connect(w)
    }
  }
  async function reach(id, scope, expected) {
    const current = () => {
      const r = latest(id)
      if (scope === 'run') return status(r)
      return status(fleet.get(r.workerId)?.jobs.get(jobKey(r.state)))
    }
    await pump(Infinity, () => current() === expected)
    assert.equal(current(), expected, `${scope} checkpoint ${expected}`)
  }
  const cancel = (name, id) => step(latest(id), cmd(name), fleet.get(latest(id).workerId))
  for (let i = 1; i <= workers; i++) {
    const id = `w${i}`
    const w = { id, fs: p.memFs(), lastAck: 0, ack: p.createAckTracker(), jobs: new Map(), convs: new Map(),
      link: machine(p.reduceWorker, p.initialWorker({ workerId: id, kind: 'local' })) }
    fleet.set(id, w)
    await load(w)
    await connect(w)
  }
  await pump(now)
  const { channel } = await import('node:diagnostics_channel')
  const spawn = channel('child_process')
  spawn.subscribe(onSpawn)
  const byConv = rows => id => rows.filter(x => x.convId === id)
  return {
    capabilities, submitJob, prompt, producePart, restartCoordinator, disconnect, kill, reach,
    fault: wire.fault, advance: ms => pump(now + ms), flush: () => pump(now), settle: () => pump(Infinity),
    stop: id => cancel('stop', id), pause: id => cancel('pause', id),
    continue: (id, workerId) => submitJob({ previous: latest(id), workerId }),
    compact: id => fleet.get(id).journal.compact(),
    injectResult: (offer, outcome) => append(fleet.get(offer.workerId), frame('job.result', {
      ...ids(offer.body), outcome, git, resultText: 'old', at: now,
    })),
    async revoke(id) {
      record('revoke', { workerId: id })
      const w = fleet.get(id)
      await step(w.link, cmd('revoke'), w)
      for (const r of allRuns().filter(r => r.workerId === id && status(r) !== 'terminal')) await step(r, cmd('workerGone'), w)
    },
    async probe(id) {
      const w = fleet.get(id)
      const hello = sent.find(f => f.type === 'hello' && f.workerId === id)
      const start = sent.length
      send(w, 'W2C', frame('hello', hello.body))
      await pump(now)
      const refusal = sent.slice(start).find(f => f.workerId === id && f.type === 'refuse')
      if (refusal) record('refused', { workerId: id })
      return refusal?.body.reason
    },
    killOpencode: unsupported, openPty: unsupported, ptyWrite: unsupported, ptyRead: unsupported, exec: unsupported,
    linkState: id => status(fleet.get(id).link), sent: type => sent.filter(f => f.type === type),
    trail: () => trail, events: () => events, starts: () => events.filter(e => e.kind === 'start'),
    gaps: () => gaps, duplicates: () => duplicates, journalled: () => journalled, appliedFrames: () => applied,
    attempts: () => attempts, persistedRuns: () => allRuns().map(r => r.state), results: () => results,
    convIds: () => [...new Set([...accepted, ...exported].map(x => x.convId))],
    acceptedPrompts: byConv(accepted), promptsReceived: byConv(received), opencodeParts: byConv(exported),
    storedParts: id => byConv([...store.values()])(id), spawnCount: () => spawns,
    close: () => spawn.unsubscribe(onSpawn),
  }
}
