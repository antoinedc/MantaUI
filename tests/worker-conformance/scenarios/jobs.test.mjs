import assert from 'node:assert/strict'
import { scenario } from '../harness/stack.mjs'

scenario('happy-job', async s => {
  const id = await s.submitJob()
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'])
  assert.deepEqual(s.starts().map(r => r.jobId), [id])
  assert.ok(s.appliedFrames().some(f => f.type === 'job.result'))
})

scenario('slots', async s => {
  for (let i = 0; i < 5; i++) await s.submitJob()
  await s.settle()
  assert.equal(s.starts().length, 5)
  assert.ok(s.results().every(r => r.outcome === 'done'))
}, { slots: 2 })

for (const type of ['accept', 'start']) {
  scenario(`lost-${type}`, async s => {
    s.fault({ type, action: 'drop' })
    const id = await s.submitJob()
    await s.flush()
    assert.equal(s.starts().length, 0)
    await s.disconnect('w1', 1000)
    await s.settle()
    assert.deepEqual(s.starts().map(r => r.jobId), [id])
    assert.equal(s.results()[0].outcome, 'done')
  })
}

scenario('offer-race', async s => {
  s.fault({ type: 'accept', action: 'delay', ms: 31000 })
  await s.submitJob()
  await s.advance(32000)
  const offers = s.sent('offer')
  assert.equal(new Set(offers.map(f => f.workerId)).size, 2)
  assert.equal(offers[1].body.epoch, offers[0].body.epoch + 1)
  assert.deepEqual(s.starts().map(r => r.workerId), [offers[1].workerId])
  await s.settle()
  assert.equal(s.results()[0].outcome, 'done')
}, { workers: 2 })

scenario('stale-epoch', async s => {
  s.fault({ type: 'accept', action: 'delay', ms: 31000 })
  const id = await s.submitJob()
  await s.advance(32000)
  const old = s.sent('offer')[0]
  await s.injectResult(old, 'failed')
  await s.flush()
  assert.equal(s.results().length, 0, 'old epoch decided the live run')
  assert.ok(s.sent('job.cancel').some(f => f.workerId === old.workerId && f.body.epoch === old.body.epoch))
  await s.settle()
  assert.deepEqual(s.results().map(r => [r.jobId, r.outcome]), [[id, 'done']])
}, { workers: 2 })

scenario('stop-unreachable', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  await s.disconnect('w1', 60000)
  await s.advance(46000)
  assert.equal(s.linkState('w1'), 'unreachable')
  await s.stop(id)
  assert.equal(s.results().length, 0)
  await s.settle()
  assert.equal(s.results()[0].outcome, 'stopped')
})

scenario('offline-limit', async s => {
  const id = await s.submitJob({ ceilingMs: 10000 })
  await s.reach(id, 'run', 'running')
  await s.disconnect('w1', 60000)
  await s.advance(12000)
  assert.ok(s.journalled().some(f => f.type === 'job.result' && f.body.outcome === 'timed_out'))
  assert.equal(s.results().length, 0)
  await s.settle()
  assert.equal(s.results()[0].outcome, 'timed_out')
})

scenario('revoke-mid-run', async s => {
  const id = await s.submitJob({ workerId: 'w1' })
  await s.reach(id, 'run', 'running')
  await s.revoke('w1')
  await s.advance(1000)
  assert.equal(await s.probe('w1'), 'revoked', 'I5')
  const next = await s.submitJob()
  await s.settle()
  assert.equal(s.starts().find(r => r.jobId === next)?.workerId, 'w2')
  assert.notEqual(s.results().find(r => r.jobId === id)?.outcome, 'done')
}, { workers: 2 })
