import assert from 'node:assert/strict'
import { scenario } from '../harness/stack.mjs'

scenario('happy-chat', async s => {
  await s.prompt('chat', 'first')
  await s.settle()
  assert.ok(s.opencodeParts('chat').some(p => p.final), 'I9: no final part produced')
  assert.equal(s.promptsReceived('chat').length, 1, 'I8')
})

scenario('restart-chat', async s => {
  await s.prompt('chat', 'first')
  await s.settle()
  const before = structuredClone(s.storedParts('chat'))
  assert.ok(before.length)
  s.fault({ type: 'conv.prompt', action: 'drop' })
  await s.prompt('chat', 'second')
  await s.flush()
  assert.equal(s.promptsReceived('chat').length, 1)
  await s.restartCoordinator()
  await s.settle()
  assert.deepEqual(s.promptsReceived('chat').map(p => p.text), ['first', 'second'], 'I6')
  for (const part of before) assert.ok(s.storedParts('chat').some(p => p.partId === part.partId), 'I6')
})

scenario('journal-replay', async s => {
  s.fault({ type: 'job.state', action: 'reorder' })
  s.fault({ type: 'job.result', action: 'duplicate' })
  const id = await s.submitJob()
  await s.reach(id, 'job', 'reported')
  await s.flush()
  assert.ok(s.gaps().length, 'I3: must actually deliver out of order')
  // Both original copies can hit the gap. Duplicate the in-order replay too.
  s.fault({ type: 'job.result', action: 'duplicate' })
  await s.disconnect('w1', 100)
  await s.settle()
  assert.ok(s.duplicates().length, 'I3: no duplicate delivered')
  assert.deepEqual(s.results().map(r => r.outcome), ['done'])
})

async function compactFinal(s) {
  await s.prompt('chat', 'baseline')
  await s.settle()
  await s.disconnect('w1', 5000)
  await s.producePart('chat', 'x'.repeat(8192), true)
  await s.producePart('chat', 'y'.repeat(8192), true)
  await s.compact('w1')
  await s.kill('w1')
  await s.settle()
  assert.ok(s.opencodeParts('chat').filter(p => p.final).length >= 3, 'I9')
}

// Keep the overflow case separate: if append rejects the first final part,
// that failure must not mask whether compact() preserves admitted frames.
scenario('compact-final', async s => {
  await s.prompt('chat', 'baseline')
  await s.settle()
  await s.disconnect('w1', 5000)
  await s.producePart('chat', 'x'.repeat(2048), true)
  await s.producePart('chat', 'y'.repeat(2048), true)
  await s.flush()
  assert.equal(s.backlog('w1'), 1, 'the second part must find the journal full and wait')
  await s.compact('w1')
  await s.kill('w1')
  await s.settle()
  // Killed while a part was waiting: I9 still requires both produced finals.
  assert.ok(s.opencodeParts('chat').filter(p => p.final).length >= 3, 'I9')
}, { capBytes: 4096 })
scenario('compact-final-admitted', compactFinal, { capBytes: 24000 })

scenario('compact-revision-gap', async s => {
  await s.prompt('chat', 'baseline')
  await s.settle()
  await s.disconnect('w1', 5000)
  const draft = await s.producePart('chat', 'draft', false)
  await s.producePart('chat', 'final', true, draft.messageId, draft.partId, 2)
  await s.compact('w1')
  await s.settle()
  assert.ok(s.storedParts('chat').some(p => p.partId === draft.partId && p.rev === 2 && p.final),
    'I9 final revision blocked behind compacted sequence')
})

scenario('busy-stream-is-acked', async s => {
  await s.prompt('chat', 'baseline')
  await s.settle()
  for (let i = 0; i < 300; i++) {
    await s.producePart('chat', `part ${i}`, true)
    if (i % 10 === 0) await s.advance(50)
  }
  await s.advance(1100)
  assert.equal(s.pendingFrames('w1'), 0, 'a worker that only talks must still be able to trim its journal')
  await s.settle()
})

scenario('journal-full-keeps-the-result', async s => {
  await s.prompt('chat', 'baseline')
  const ids = [await s.submitJob({ ceilingMs: 10000 }), await s.submitJob({ ceilingMs: 10000 })]
  for (const id of ids) await s.reach(id, 'job', 'running')
  await s.disconnect('w1', 60000)
  for (let i = 0; i < 100; i++) await s.producePart('chat', `${i}`.padEnd(100, 'x'), true) // small ones: what is left free is less than the ending needs
  await s.advance(12000)
  assert.ok(s.backlog('w1') > 0, 'the journal must really be full')
  assert.equal(s.journalled().filter(f => f.type === 'job.result').length, 2, 'both results found their reserve')
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['timed_out', 'timed_out'])
  assert.equal(s.storedParts('chat').length, 101, 'and every waiting part arrived')
}, { capBytes: 24000, slots: 2 })

scenario('message-while-ending', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'job', 'launching')
  await s.prompt(id, 'early')
  await s.reach(id, 'job', 'finishing')
  await s.prompt(id, 'too late')
  await s.settle()
  assert.deepEqual(s.promptsReceived(id).map(p => p.text), ['early'], 'a task on its way out takes no message')
  await s.continue(id)
  await s.settle()
  assert.deepEqual(s.promptsReceived(id).map(p => p.text), ['early', 'too late'], 'the next round does')
})

scenario('message-called-back-by-a-stop', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'job', 'running')
  await s.flush()
  await s.prompt(id, 'just before the stop')
  await s.stop(id)
  await s.settle()
  assert.equal(s.promptsReceived(id).length, 0, 'a message must not start a turn in a task that was stopped')
  await s.continue(id)
  await s.settle()
  assert.deepEqual(s.promptsReceived(id).map(p => p.text), ['just before the stop'])
})
