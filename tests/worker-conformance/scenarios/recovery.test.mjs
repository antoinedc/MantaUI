import assert from 'node:assert/strict'
import { scenario } from '../harness/stack.mjs'

for (const state of ['queued', 'offered', 'assigned', 'running', 'terminal', 'waking']) {
  scenario(`restart-${state}`, async s => {
    if (state === 'waking') await s.sleepWorker('w1')
    const id = await s.submitJob()
    await s.reach(id, 'run', state)
    await s.restartCoordinator()
    await s.settle()
    assert.deepEqual(s.starts().map(x => x.jobId), [id], 'I6')
    assert.equal(s.results()[0].outcome, 'done', 'I6')
  }, { needs: state === 'waking' ? 'wake' : undefined })
}

for (const state of ['accepted', 'preparing', 'launching', 'running', 'pausing', 'stopping', 'finishing', 'reported', 'retained']) {
  for (const fault of ['disconnect', 'kill']) {
    scenario(`${fault}-${state}`, async (s, seed) => {
      const id = await s.submitJob()
      if (['pausing', 'stopping'].includes(state)) {
        await s.reach(id, 'run', 'running')
        if (state === 'pausing') await s.pause(id)
        else await s.stop(id)
      }
      await s.reach(id, 'job', state)
      if (fault === 'kill') await s.kill('w1')
      else await s.disconnect('w1', 500 + seed * 137 % 59000)
      await s.settle()
      assert.equal(s.starts().length, 1, 'I1')
      const expected = ({ pausing: 'paused', stopping: 'stopped' })[state] ?? 'done'
      if (fault === 'disconnect' || ['reported', 'retained'].includes(state)) {
        assert.equal(s.results()[0].outcome, expected, 'I7 / durable result')
      } else {
        // the engine died with the daemon: a running turn is cut off, everything else ends as it would have
        assert.equal(s.results()[0].outcome, ['launching', 'running'].includes(state) ? 'failed' : expected)
        if (['launching', 'running'].includes(state)) assert.equal(s.results()[0].endCode, 'engine-lost')
      }
    })
  }
}

scenario('opencode-killed', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  await s.killOpencode('w1')
  await s.settle()
  assert.equal(s.results()[0].outcome, 'failed')
  assert.equal(s.results()[0].endCode, 'engine-lost')
}, { needs: 'opencode' })

for (const target of ['w1', 'w2']) {
  scenario(`continue-${target === 'w1' ? 'same' : 'other'}`, async s => {
    const id = await s.submitJob({ workerId: 'w1' })
    await s.reach(id, 'run', 'running')
    await s.pause(id)
    await s.settle()
    await s.continue(id, target)
    await s.settle()
    assert.deepEqual(s.starts().map(r => r.workerId), ['w1', target])
    checkRounds(s, id)
  }, { workers: 2 })
}

function checkRounds(s, id) {
  const rounds = s.starts().filter(r => r.jobId === id)
  assert.equal(rounds.length, 2)
  assert.equal(rounds[1].attempt, rounds[0].attempt + 1)
  const results = s.results().filter(r => r.jobId === id)
  assert.deepEqual(results.map(r => r.outcome), ['paused', 'done'])
  assert.deepEqual(rounds[1].continuation, {
    previousAttempt: rounds[0].attempt, previousWorkerId: rounds[0].workerId,
    branchHeadSha: results[0].git.headSha,
  })
}

scenario('switch-over', async s => {
  const ids = [await s.submitJob(), await s.submitJob(), await s.submitJob()]
  for (const id of ids) await s.reach(id, 'run', 'running')
  assert.equal(s.starts().length, 3)
  for (const id of ids) await s.pause(id)
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['paused', 'paused', 'paused'])
  await s.restartCoordinator()
  await s.kill('w1')
  for (const id of ids) await s.continue(id)
  await s.settle()
  for (const id of ids) checkRounds(s, id)
}, { slots: 3 })

// The daemon dies and its engine does not (an update, a crash, an OOM of the daemon): no state may lose or repeat anything.
for (const state of ['accepted', 'preparing', 'launching', 'running', 'pausing', 'stopping', 'finishing', 'reported', 'retained']) {
  scenario(`daemon-restart-${state}`, async s => {
    const id = await s.submitJob()
    if (['pausing', 'stopping'].includes(state)) {
      await s.reach(id, 'run', 'running')
      if (state === 'pausing') await s.pause(id)
      else await s.stop(id)
    }
    await s.reach(id, 'job', state)
    await s.kill('w1', { engine: 'alive' })
    await s.settle()
    assert.equal(s.starts().length, 1, 'I1')
    assert.equal(s.results()[0].outcome, ({ pausing: 'paused', stopping: 'stopped' })[state] ?? 'done')
  })
}

// Killed in the middle of a disk write, at every write of a whole task's life.
for (let write = 1; write <= 12; write++) {
  scenario(`torn-write-${write}`, async (s, seed) => {
    s.armCrash('w1', write)
    await s.submitJob()
    await s.prompt('chat', 'hello')
    for (let i = 0; i < 40 && !s.isDead('w1'); i++) await s.advance(5000)
    if (s.isDead('w1')) await s.kill('w1', { engine: seed % 2 ? 'alive' : 'lost', midWrite: true })
    await s.settle()
    assert.ok(['done', 'failed'].includes(s.results()[0].outcome))
    if (seed % 2) assert.equal(s.results()[0].outcome, 'done')
  })
}

scenario('machine-gone', async s => {
  const id = await s.submitJob({ workerId: 'w1' })
  await s.reach(id, 'run', 'running')
  await s.machineGone('w1')
  await s.flush()
  assert.deepEqual(s.results().map(r => [r.outcome, r.endCode]), [['failed', 'machine-lost']], 'the provider knows: nobody waits for the ceiling')
  await s.continue(id, 'w2')
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['failed', 'done'])
}, { workers: 2, needs: 'provider' })

scenario('store-restored-from-copy', async s => {
  await s.prompt('chat', 'first')
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  const copy = s.copyStore()
  await s.prompt('chat', 'second')
  await s.reach(id, 'job', 'retained') // the worker has trimmed the result: only it still knows
  await s.restoreStore(copy)
  await s.settle()
  await s.advance(20000)
  assert.equal(s.storedParts('chat').length, 2, 'the conversation is whole again')
  assert.equal(s.persistedRuns()[0].status, 'terminal')
  assert.equal(s.persistedRuns()[0].outcome, 'done')
}, { needs: 'storeCopy' })

scenario('late-result', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  await s.disconnect('w1', 3 * 3600000) // longer than its limit plus the grace
  await s.advance(2.9 * 3600000)
  assert.deepEqual(s.results().map(r => [r.outcome, r.endCode]), [['failed', 'machine-lost']])
  await s.advance(0.2 * 3600000)
  assert.ok(s.appliedFrames().some(f => f.type === 'job.result'), 'the real result must really arrive')
  assert.equal(s.results().length, 1, 'too late: kept, never delivered')
})
