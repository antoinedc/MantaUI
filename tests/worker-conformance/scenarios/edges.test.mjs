// The edges of the contract: what a broken or hostile worker sends, a machine that was replaced, a conversation on two machines,
// subagents, a newer worker, and what must never happen between two steps (review of 23 Dec 2026).
import assert from 'node:assert/strict'
import { scenario } from '../harness/stack.mjs'

const texts = (s, id) => s.storedParts(id).map(p => p.part.text)
const ofRun = offer => ({ jobId: offer.body.jobId, attempt: offer.body.attempt, epoch: offer.body.epoch })

// ---- 1. nothing is stored that throws again at the next start ----

scenario('poison-chunks', async s => {
  const good = await s.submitJob({ workerId: 'w1' })
  const id = await s.submitJob({ workerId: 'w2' })
  await s.reach(id, 'run', 'running')
  const offer = s.sent('offer').find(f => f.workerId === 'w2')
  const sessionId = offer.body.params.session.id
  const poison = async () => {
    for (const chunk of [0, 1]) await s.hostile('w2', 'conv.part', { convId: id, sessionId, messageId: 'm', messageSeq: 0, partId: 'm:0', ordinal: 0, rev: 1, final: true, part: '{"not json', chunk, of: 2 })
    await s.flush()
  }
  await poison()
  assert.equal(s.linkState('w2'), 'online', 'the first time only the link is closed')
  await s.advance(10)
  await s.hostile('w2', 'conv.part', { convId: id, sessionId, messageId: 'm', messageSeq: 0, partId: 'm:0', ordinal: 0, rev: 1, final: true, part: '{"not json', chunk: 1, of: 2 })
  assert.equal(s.linkState('w2'), 'revoked', 'it would send it for ever')
  await s.restartCoordinator()
  await s.settle()
  const end = Object.fromEntries(s.results().map(r => [r.jobId, r.endCode]))
  assert.deepEqual(end, { [good]: 'completed', [id]: 'worker-revoked' })
}, { workers: 2, forged: true })

for (const [name, body] of Object.entries({
  'chunk-out-of-range': id => ({ convId: id, sessionId: 's', messageId: 'm', messageSeq: 0, partId: 'p', ordinal: 0, rev: 1, final: true, part: 'x', chunk: 5, of: 2 }),
  'child-of-another-name': id => ({ convId: 'chat', parentConvId: id, sessionId: 's' }),
})) scenario(`bad-frame-${name}`, async s => {
  const id = await s.submitJob({ workerId: 'w1' })
  await s.reach(id, 'run', 'running')
  await s.hostile('w1', name.startsWith('child') ? 'conv.child' : 'conv.part', body(id))
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'], 'one bad frame costs a reconnect, not the task')
})

scenario('oversized-message', async s => {
  await s.prompt('chat', 'first')
  await s.settle()
  const picture = 'x'.repeat(1200000)
  await assert.rejects(s.prompt('chat', 'look', { parts: [{ type: 'text', text: 'look' }, { type: 'file', url: picture }] }), { name: 'BadInput', code: 'too_large' })
  await s.restartCoordinator()
  await s.settle()
  const attachments = [{ sha256: 'a'.repeat(64), bytes: picture.length, mime: 'image/png' }]
  await s.prompt('chat', 'look again', { attachments })
  await s.settle()
  assert.deepEqual(s.promptsReceived('chat').map(p => p.text), ['first', 'look again'])
  assert.deepEqual(s.promptsReceived('chat')[1].attachments, attachments, 'the machine is told what to fetch')
})

scenario('impossible-offer', async s => {
  await assert.rejects(s.submitJob({ workdir: { setup: null } }), { name: 'BadInput', code: 'invalid' })
  await s.restartCoordinator()
  await s.submitJob()
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'])
})

scenario('huge-result', async s => {
  const id = await s.submitJob({ resultText: '\u0000é'.repeat(600000) })
  await s.reach(id, 'job', 'reported')
  assert.equal(s.isDead('w1'), false)
  await s.kill('w1', { engine: 'alive' })
  await s.settle()
  assert.equal(s.results()[0].outcome, 'done')
  assert.match(s.results()[0].resultText, /cut here: the whole text is in the conversation/)
})

scenario('daemon-says-nonsense', async s => {
  const id = await s.submitJob({ git: { branch: 7 } })
  await s.reach(id, 'job', 'running')
  await assert.rejects(s.say('w1', 'conv.status', { convId: id, state: 'busy', at: 1, detail: 'x'.repeat(1200000) }), { code: 'too_large' })
  await assert.rejects(s.say('w1', 'conv.status', { convId: id, state: 'sleepy', at: 1 }), { code: 'invalid' })
  await s.settle()
  assert.equal(s.isDead('w1'), false)
  assert.equal(s.results()[0].outcome, 'done')
  assert.equal(s.workLeftOn(s.results()[0].git), true, 'nobody could say what is in the folder: the machine is kept')
})

// ---- 2 and 3. a machine that was replaced; one conversation on two machines ----

scenario('replaced-machine', async s => {
  const id = await s.submitJob({ workerId: 'w1' })
  await s.reach(id, 'run', 'running')
  await s.producePart(id, 'one', true)
  await s.producePart(id, 'two', true)
  await s.flush()
  await s.disconnect('w1', 40 * 60000)
  await s.producePart(id, 'three', true)
  await s.say('w1', 'conv.ask', { convId: id, askId: 'old', kind: 'question', body: {} })
  await s.say('w1', 'conv.status', { convId: id, state: 'busy', at: 1 })
  await s.advance(34 * 60000)
  assert.deepEqual(s.results().map(r => r.endCode), ['machine-lost'])
  await s.continue(id, 'w2')
  await s.reach(id, 'run', 'running')
  await s.producePart(id, 'four', true, undefined, undefined, 1, 'w2')
  await s.producePart(id, 'five', true, undefined, undefined, 1, 'w2')
  let answer
  s.toolCall('w1', { callId: 'merge', convId: id, path: '/api/agent/merge' }).then(r => { answer = r })
  await s.disconnect('w1', 1)
  await s.advance(1000)
  assert.equal(answer.error, 'denied', 'a tool of the replaced machine')
  assert.equal(s.toolEffects().length, 0)
  assert.equal(s.told('conv.ask').length + s.told('conv.status').length, 0, 'its question and status are not news')
  await s.settle()
  assert.deepEqual(texts(s, id), ['one', 'two', 'three', 'four', 'five'], 'its history is kept, before what came after it')
}, { workers: 2 })

scenario('tool-after-the-end', async s => {
  const id = await s.submitJob()
  await s.settle()
  let answer
  s.toolCall('w1', { callId: 'late', convId: id }).then(r => { answer = r })
  await s.advance(1000)
  assert.equal(answer.error, 'denied')
  assert.equal(s.toolEffects().length, 0)
})

scenario('tool-of-an-earlier-round', async s => {
  const id = await s.submitJob()
  await s.settle()
  const run = ofRun(s.sent('offer')[0])
  await s.continue(id)
  await s.reach(id, 'run', 'running')
  await s.hostile('w1', 'tool.call', { callId: 'old', convId: id, afterSeq: 0, method: 'POST', path: '/api/agent/merge', run })
  await s.advance(100)
  assert.equal(s.toolEffects().length, 0)
  await s.settle()
})

scenario('poison-depth', async s => {
  const id = await s.submitJob({ workerId: 'w2' })
  await s.reach(id, 'run', 'running')
  const sessionId = s.sent('offer')[0].body.params.session.id
  const half = 400000
  const again = async () => {
    for (const [chunk, part] of ['['.repeat(half), ']'.repeat(half)].entries()) await s.hostile('w2', 'conv.part', { convId: id, sessionId, messageId: 'm', messageSeq: 0, partId: 'm:0', ordinal: 0, rev: 1, final: true, part, chunk, of: 2 })
    await s.flush()
  }
  await again()
  assert.equal(s.storedParts(id).length, 0)
  await s.restartCoordinator()
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'], 'the server lives, and so does the task')
}, { workers: 2, forged: true })

scenario('revoke-survives-a-rollback', async s => {
  const mine = await s.submitJob({ workerId: 'w1' })
  const id = await s.submitJob({ workerId: 'w2' })
  await s.reach(id, 'run', 'running')
  await s.reach(mine, 'run', 'running')
  const sessionId = s.sent('offer').find(f => f.workerId === 'w2').body.params.session.id
  const chunk = (n, part) => ({ convId: id, sessionId, messageId: 'm', messageSeq: 0, partId: 'm:0', ordinal: 0, rev: 1, final: true, part, chunk: n, of: 2 })
  s.hostileBatch('w2', [
    ['conv.status', { convId: mine, state: 'busy', at: 1 }, 1],
    ['conv.part', chunk(0, '{no'), 2, 0],
    ['conv.part', chunk(1, 'json'), 3],
  ])
  assert.equal(s.linkState('w2'), 'revoked')
  await s.flush()
  await s.restartCoordinator()
  await s.flush()
  assert.equal(s.linkState('w2'), 'revoked', 'the store knows it too')
  assert.equal(await s.probe('w2'), 'revoked')
  await s.settle()
  assert.deepEqual(Object.fromEntries(s.results().map(r => [r.jobId, r.endCode])), { [mine]: 'completed', [id]: 'worker-revoked' })
}, { workers: 2, forged: true })

scenario('newer-worker-unknown-method', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  const run = ofRun(s.sent('offer')[0])
  for (const callId of ['a', 'b', 'c']) {
    await s.hostile('w1', 'tool.call', { callId, convId: id, afterSeq: 0, method: 'PATCH', path: '/x', run })
    await s.advance(100)
  }
  assert.deepEqual(s.sent('tool.call').map(f => f.body.error), ['unsupported', 'unsupported', 'unsupported'])
  assert.equal(s.toolEffects().length, 0)
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'])
})

scenario('newer-worker-odd-type', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  await s.hostile('w1', 'constructor', {})
  await s.hostile('w1', 'future.thing', {}, { seq: 0 })
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'])
})

for (const [name, type, extra] of [['number-beyond-counting', 'future.thing', { seq: 2 ** 53, prev: 0 }], ['deep-nesting', 'conv.part', {}]]) scenario(`bad-frame-${name}`, async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  const sessionId = s.sent('offer')[0].body.params.session.id
  await s.hostile('w1', type, { convId: id, sessionId, messageId: 'm', messageSeq: 0, partId: 'm:0', ordinal: 0, rev: 1, final: true, part: type === 'conv.part' ? JSON.parse('['.repeat(150) + ']'.repeat(150)) : 1 }, extra)
  assert.equal(s.storedParts(id).length, 0)
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'])
})

scenario('event-over-the-limit', async s => {
  await s.prompt('chat', 'hello')
  await s.settle()
  s.watch('w1', 'chat')
  await s.flush()
  s.event('w1', 'chat', { type: 'big', text: 'x'.repeat(1200000) })
  s.event('w1', 'chat', { type: 'small' })
  await s.flush()
  assert.deepEqual(s.told('conv.event').map(e => e.event.type), ['small'])
})

scenario('restored-copy-older-than-the-task', async s => {
  const id = await s.submitJob({ workerId: 'w1' })
  const copy = s.copyStore() // still queued here
  await s.reach(id, 'run', 'running')
  await s.restoreStore(copy)
  await s.advance(1000)
  assert.equal(s.linkState('w1'), 'revoked', 'it speaks of a task this store never gave it')
  s.retarget(id, 'w2')
  await s.settle()
  assert.deepEqual(s.results().map(r => [r.outcome, r.workerId]), [['done', 'w2']])
}, { workers: 2, needs: 'storeCopy', startsAgain: true })

scenario('reply-reference-opens-nothing', async s => {
  const id = await s.submitJob({ workerId: 'w1' })
  await s.reach(id, 'run', 'running')
  const sessionId = s.sent('offer')[0].body.params.session.id
  await s.hostile('w2', 'conv.child', { convId: `${id}/ses_x`, parentConvId: id, sessionId: 'ses_x' }, { re: 'anything' })
  await s.hostile('w2', 'conv.part', { convId: id, sessionId, messageId: 'm', messageSeq: 0, partId: 'm:0', ordinal: 0, rev: 1, final: true, part: { text: 'forged' } }, { re: 'anything' })
  await s.hostile('w2', 'conv.ask', { convId: id, askId: 'x', kind: 'question', body: {} }, { re: 'anything' })
  await s.flush()
  assert.equal(s.storedParts(id).length + s.told('conv.ask').length + s.told('conv.child').length, 0, "another task's conversation")
  await s.settle()
  assert.deepEqual(s.results().map(r => [r.outcome, r.workerId]), [['done', 'w1']])
}, { workers: 2, forged: true })

scenario('deleted-machine-comes-back', async s => {
  const id = await s.submitJob({ workerId: 'w1' })
  await s.reach(id, 'run', 'running')
  await s.machineGone('w1')
  await s.flush()
  assert.equal(await s.probe('w1'), 'revoked', 'its credential died with it')
  assert.deepEqual(s.results().map(r => r.endCode), ['machine-lost'])
})

// ---- 4. subagents ----

scenario('subagent-survives-a-crash', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  for (const text of ['a', 'b', 'c']) await s.producePart(id, text, true)
  const child = await s.child('w1', id, 'ses_child')
  await s.producePart(child, 'child 1', true)
  await s.say('w1', 'conv.ask', { convId: child, askId: 'q', kind: 'permission', body: {} })
  await s.flush()
  await s.producePart(child, 'child 2', true, undefined, undefined, 1, 'w1', { lost: true })
  await s.producePart(id, 'd', true, undefined, undefined, 1, 'w1', { lost: true })
  await s.kill('w1', { engine: 'alive' })
  await s.advance(100)
  assert.deepEqual(texts(s, child), ['child 1', 'child 2'])
  assert.deepEqual(texts(s, id), ['a', 'b', 'c', 'd'])
  await s.restartCoordinator()
  await s.answer(child, 'q', 'yes')
  await s.advance(100)
  assert.deepEqual(s.answers(), [{ convId: child, askId: 'q', answer: 'yes' }])
  let answer
  s.toolCall('w1', { callId: 'c', convId: child }).then(r => { answer = r })
  await s.advance(100)
  assert.equal(answer.status, 200, 'a subagent uses tools as part of the task')
  await s.settle()
  s.toolCall('w1', { callId: 'd', convId: child }).then(r => { answer = r })
  await s.advance(100)
  assert.equal(answer.error, 'denied', 'and not after its end')
  await assert.rejects(s.prompt(child, 'hello'), { code: 'invalid' })
})

scenario('subagent-of-a-restored-store', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  const copy = s.copyStore()
  const child = await s.child('w1', id, 'ses_child')
  await s.producePart(child, 'child 1', true)
  await s.advance(2000) // acknowledged and trimmed: only the engine still has it
  await s.restoreStore(copy)
  await s.advance(5000)
  assert.deepEqual(texts(s, child), ['child 1'])
  await s.settle()
}, { needs: 'storeCopy' })

// ---- 5. a newer worker ----

scenario('newer-worker-unknown-frame', async s => {
  s.translate(f => f.type === 'job.state' && f.body.state === 'launching' ? { ...f, type: 'job.telemetry' } : f)
  await s.submitJob()
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'])
  assert.equal(s.gaps().length, 0, 'counted, not read')
})

scenario('newer-worker-unknown-codes', async s => {
  s.translate(f => f.type === 'job.result' ? { ...f, body: { ...f.body, endCode: 'ran-out-of-luck', endReason: 'why' } } : f.type === 'job.state' && f.body.state === 'launching' ? { ...f, body: { ...f.body, state: 'warming' } } : f)
  await s.submitJob()
  await s.settle()
  assert.deepEqual(s.results().map(r => [r.outcome, r.endCode, r.endReason]), [['done', 'other', 'ran-out-of-luck: why']])
})

// ---- 6 and 7 ----

scenario('tool-call-empty-answer', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  let answer
  s.toolCall('w1', { callId: 'once', convId: id, path: '/api/empty' }).then(r => { answer = r })
  await s.advance(1000)
  assert.deepEqual(answer, { status: 204, body: null })
  await s.settle()
  assert.equal(s.toolEffects().length, 1)
})

scenario('uncommitted-work-is-named', async s => {
  const git = { branch: 'test', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), delivered: true, commits: 1 }
  await s.submitJob({ git: { ...git, uncommitted: { count: 1, paths: ['draft.md'] } } })
  await s.submitJob({ git: { ...git, uncommitted: { count: 0, paths: [] } } })
  await s.settle()
  const byLeft = s.results().map(r => [r.git.uncommitted.paths, s.workLeftOn(r.git)])
  assert.deepEqual(byLeft, [[['draft.md'], true], [[], false]])
})

// What was saved beside the branch (HTTP.kept) travels with the result, however much was left out; it changes nothing about keeping the machine.
scenario('saved-state-is-named', async s => {
  const git = { branch: 'test', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), delivered: true, commits: 0, uncommitted: { count: 1, paths: ['big.bin'] } }
  const long = 'p'.repeat(5000)
  const kept = { sha: 'c'.repeat(40), left: { count: 600, files: Array.from({ length: 600 }, () => ({ path: long, bytes: 1 })) }, notes: Array(600).fill(long) }
  await s.submitJob({ git: { ...git, kept } })
  await s.settle()
  const [r] = s.results()
  assert.deepEqual([r.git.kept.sha, r.git.kept.left.count, r.git.kept.left.files.length, r.git.kept.notes.length], [kept.sha, 600, 20, 20])
  assert.equal(s.workLeftOn(r.git), true)
})

// ---- the way out of a pause (8) ----

for (const [pause, expected] of [['outcome', ['done', 'completed']], ['limit', ['paused', 'paused']]]) {
  scenario(`pause-ended-by-${pause === 'limit' ? 'the-time-limit' : 'the-turn'}`, async s => {
    const id = await s.submitJob({ pause })
    await s.reach(id, 'run', 'running')
    await s.pause(id)
    await s.settle()
    assert.deepEqual(s.results().map(r => [r.outcome, r.endCode]), [expected])
  })
}

// ---- 10 and 11 ----

scenario('late-close-of-an-old-socket', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  await s.disconnect('w1', 1)
  await s.advance(10)
  const hellos = s.sent('hello').length
  s.lateClose('w1')
  await s.stop(id)
  await s.advance(1000)
  assert.equal(s.results()[0]?.outcome, 'stopped', 'the new link still hears')
  assert.equal(s.sent('hello').length, hellos)
  await s.settle()
})

scenario('machine-made-for-one-task', async s => {
  const id = await s.submitJob({ workerId: 'w2' })
  await s.advance(5000)
  assert.equal(s.sent('offer').length, 0, 'whatever the host picks')
  s.retarget(id, 'w1')
  await s.settle()
  assert.deepEqual(s.starts().map(r => r.workerId), ['w1'])
}, { workers: 2, tied: { w2: 'another-job' } })

// ---- defects the suite did not see ----

scenario('tool-call-waits-for-its-frames', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  s.fault({ type: 'conv.part', action: 'drop' })
  await s.producePart(id, 'the running tool call', true)
  await s.flush()
  let answer
  s.toolCall('w1', { callId: 'once', convId: id }).then(r => { answer = r })
  await s.advance(5000)
  assert.equal(answer.status, 200)
  assert.deepEqual(s.toolEffects().map(e => e.stored), [1], 'the part it is checked against was stored first')
  await s.settle()
})

scenario('compact-keeps-the-checkpoints', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  const draft = await s.producePart(id, 'draft', false)
  await s.producePart(id, 'final', true, draft.messageId, draft.partId, 2)
  await s.disconnect('w1', 1000)
  await s.producePart(id, 'x', false, draft.messageId, 'p2', 1)
  await s.producePart(id, 'y', true, draft.messageId, 'p2', 2)
  await s.compact('w1')
  await s.kill('w1', { engine: 'alive' })
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'], 'the task is still known')
})

scenario('parent-refuses-once', async s => {
  s.refuseResults(1)
  const id = await s.submitJob()
  await s.reach(id, 'run', 'terminal')
  await s.flush()
  assert.equal(s.results().length, 0)
  await s.restartCoordinator()
  await s.settle()
  assert.deepEqual(s.results().map(r => r.outcome), ['done'])
})

scenario('half-a-record-is-not-read', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'run', 'running')
  await s.producePart(id, 'x'.repeat(300), true, undefined, undefined, 1, 'w1', { firstChunkOnly: true })
  await s.flush()
  await s.kill('w1', { engine: 'alive' })
  await s.settle()
  assert.deepEqual(texts(s, id), ['x'.repeat(300)])
})

scenario('limit-while-preparing', async s => {
  await s.submitJob({ ceilingMs: 10000, prepareMs: 60000 })
  await s.advance(11000)
  assert.deepEqual(s.results().map(r => [r.outcome, r.endCode]), [['timed_out', 'time-limit']])
  await s.settle()
})

scenario('message-while-ending-is-named', async s => {
  const id = await s.submitJob()
  await s.reach(id, 'job', 'finishing')
  await s.prompt(id, 'too late')
  await s.settle()
  assert.equal(s.waiting(id).length, 1, 'whoever runs tasks sees that a next round is owed')
  await s.continue(id)
  await s.settle()
  assert.equal(s.waiting(id).length, 0)
})
