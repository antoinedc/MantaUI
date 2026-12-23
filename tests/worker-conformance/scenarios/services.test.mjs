import assert from 'node:assert/strict'
import { scenario } from '../harness/stack.mjs'

scenario('wake-prompt', async s => {
  await s.sleepWorker('w1')
  await s.prompt('chat', 'wake')
  await s.settle()
  assert.equal(s.linkState('w1'), 'online')
  assert.equal(s.promptsReceived('chat').length, 1)
}, { needs: 'wake' })

for (const gap of [false, true]) {
  scenario(gap ? 'pty-gap' : 'pty-replay', async s => {
    const id = await s.openPty({ cmd: 'sh', cols: 80, rows: 24 })
    const { offset } = await s.ptyRead(id)
    await s.ptyWrite(id, `read trigger; head -c ${gap ? 300000 : 128} /dev/zero | tr '\\0' x; echo END\n`)
    await s.disconnect('w1', 5000)
    await s.ptyTrigger(id) // worker-local fixture releases read while disconnected
    await s.advance(5100)
    const replay = await s.ptyRead(id, offset)
    assert.equal(Boolean(replay.gap), gap)
    if (!gap) assert.match(replay.text, /x{128}END/)
    await s.ptyWrite(id, 'echo still-$$\n')
    assert.match((await s.ptyRead(id)).text, /still-\d+/)
  }, { needs: 'pty' })
}

scenario('exec-cache', async s => {
  s.fault({ type: 'exec', dir: 'W2C', action: 'drop' })
  const res = await s.exec({ execId: 'retry', command: 'echo hit >> hits; wc -l < hits' })
  assert.equal(res.stdout.trim(), '1')
  assert.equal(s.sent('exec').filter(f => f.dir === 'C2W' && f.body.execId === 'retry').length, 2)
}, { needs: 'exec' })

scenario('version-update', async s => {
  await s.setBuild('w1', '0.1.0', { min: '1.0.0', max: '1.9.0', desired: '1.1.0' })
  await s.settle()
  const hellos = s.sent('hello').map(f => f.body.build)
  assert.ok(hellos.includes('0.1.0'))
  assert.equal(hellos.at(-1), '1.1.0')
  assert.equal(s.claimsForBuild('0.1.0'), 0)
}, { needs: 'realProcesses' })

scenario('no-shared-paths', async s => {
  assert.equal(await s.workerPathVisible(), false)
  await s.submitJob()
  await s.settle()
  assert.equal(s.results()[0].outcome, 'done')
  assert.deepEqual(s.coordinatorWorkerPathReads(), [])
}, { needs: 'separateContainer' })

// ---- what a worker may do, and what an agent's tool may do ----

for (const [name, act] of Object.entries({
  result: (s, offer) => s.injectResult(offer, 'done', 'w2'),
  part: s => s.producePart(s.offer.body.jobId, 'forged', true, undefined, undefined, 1, 'w2'),
  tool: s => { s.toolCall('w2', { callId: 'x', convId: s.offer.body.jobId }) },
})) {
  scenario(`foreign-${name}`, async s => {
    const id = await s.submitJob({ workerId: 'w1' })
    await s.reach(id, 'run', 'running')
    const offer = s.offer = s.sent('offer')[0]
    await act(s, offer)
    await s.flush()
    assert.equal(s.results().length, 0, 'another machine decided the task')
    assert.equal(s.toolEffects().length, 0)
    assert.equal(s.storedParts(id).some(p => p.part.text === 'forged'), false)
    assert.equal(s.linkState('w2'), 'revoked')
    assert.equal(await s.probe('w2'), 'revoked')
    await s.settle()
    assert.deepEqual(s.results().map(r => [r.outcome, r.workerId]), [['done', 'w1']])
    s.forged = true
  }, { workers: 2, needs: 'tools', forged: true })
}

for (const fault of ['lost-answer', 'lost-call', 'duplicate']) {
  scenario(`tool-call-${fault}`, async s => {
    const id = await s.submitJob()
    await s.reach(id, 'run', 'running')
    if (fault === 'duplicate') s.fault({ type: 'tool.call', dir: 'W2C', action: 'duplicate' })
    else s.fault({ type: 'tool.call', dir: fault === 'lost-answer' ? 'C2W' : 'W2C', action: 'cut' })
    let answer
    s.toolCall('w1', { callId: 'once', convId: id }).then(r => { answer = r })
    await s.advance(100)
    await s.disconnect('w1', 1000)
    await s.advance(3000)
    assert.deepEqual(answer, { status: 200, body: { n: 1 } })
    assert.equal(s.toolEffects().length, 1)
    await s.settle()
  }, { needs: 'tools' })
}

scenario('tool-call-coordinator-dies', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  let answer
  s.toolCall('w1', { callId: 'once', convId: id }).then(r => { answer = r })
  await s.advance(10) // it has started; its answer would come after 20 ms
  assert.equal(s.toolEffects().length, 1)
  await s.restartCoordinator()
  await s.advance(5000)
  assert.equal(answer.error, 'outcome_unknown', 'the agent is told, the effect is not repeated')
  assert.equal(s.toolEffects().length, 1)
  await s.settle()
}, { needs: 'tools' })

scenario('tool-call-deadline', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  await s.disconnect('w1', 200000)
  let answer
  s.toolCall('w1', { callId: 'never', convId: id }).then(r => { answer = r })
  await s.advance(61000)
  assert.deepEqual(answer, { error: 'unreachable' })
  await s.settle()
  assert.equal(s.toolEffects().length, 0, 'given up means given up')
}, { needs: 'tools' })
