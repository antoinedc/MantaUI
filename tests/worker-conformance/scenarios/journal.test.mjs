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
  await assert.rejects(s.producePart('chat', 'y'.repeat(2048), true), { name: 'JournalFull' })
  await s.compact('w1')
  await s.kill('w1')
  await s.settle()
  // JournalFull is expected; I9 still requires recovery of both produced finals.
  assert.ok(s.opencodeParts('chat').filter(p => p.final).length >= 3, 'I9')
}, { capBytes: 4096 })
scenario('compact-final-admitted', compactFinal, { capBytes: 20000 })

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
