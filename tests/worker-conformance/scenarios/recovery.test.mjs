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
      } else assert.ok([expected, 'failed'].includes(s.results()[0].outcome))
    })
  }
}

scenario('opencode-killed', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  await s.killOpencode('w1')
  await s.settle()
  assert.equal(s.results()[0].outcome, 'failed')
  assert.match(s.results()[0].endReason, /cut off/i)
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
