import assert from 'node:assert/strict'

const attempt = r => `${r.jobId}/${r.attempt}`
const durable = f => `${f.workerId}/${f.seq}/${f.id}`

// All ledgers are append-only and outlive both processes. Never derive expectations
// from the post-recovery coordinator database or the post-trim journal.
export function check(s, { slots, forged = false, startsAgain = false }) {
  const started = s.starts().map(attempt)
  if (!startsAgain) assert.equal(new Set(started).size, started.length, 'I1 duplicate start')
  const submitted = s.attempts().map(attempt).sort()
  assert.deepEqual(s.results().map(attempt).sort(), submitted, 'I2 parent deliveries')
  // Every frame a worker put on the wire was applied, and once; the only exception is one that a later frame made pointless.
  // (Nothing a revoked worker or a deleted machine says counts any more: its runs already ended.)
  const cutOff = new Set(s.events().filter(e => e.kind === 'revoke' || e.kind === 'gone').map(e => e.workerId))
  const applied = s.appliedFrames().map(durable)
  assert.equal(new Set(applied).size, applied.length, 'I3 applied twice')
  for (const f of s.journalled().filter(f => !applied.includes(durable(f)) && !cutOff.has(f.workerId) && !(forged && f.workerId === 'w2'))) {
    const later = s.appliedFrames().filter(g => g.workerId === f.workerId && g.seq > f.seq && g.type === f.type)
    const superseded = f.type === 'job.progress' ? later.some(g => attempt(g.body) === attempt(f.body))
      : f.type === 'conv.part' && !f.body.final && later.some(g => g.body.partId === f.body.partId && g.body.rev >= f.body.rev)
    assert.ok(superseded || s.storeRestored?.(), `I3 ${f.workerId}/${f.seq} ${f.type} never applied`)
  }
  const active = new Map(), revoked = new Set(), running = new Set()
  let restarted = false
  for (const e of s.events()) {
    const w = e.workerId
    if (e.kind === 'start') {
      running.add(attempt(e))
      active.set(w, (active.get(w) ?? 0) + 1)
      assert.ok(active.get(w) <= slots, `I4 ${w} exceeded ${slots} slots`)
      assert.ok(!revoked.has(w), `I5 ${w} started after revoke`)
    }
    if (e.kind === 'end') active.set(w, active.get(w) - 1)
    if (e.kind === 'revoke') {
      revoked.add(w)
      assert.ok(s.events().some(p => p.kind === 'refused' && p.workerId === w &&
        p.at >= e.at && p.at <= e.at + 1000), 'I5 credential not refused in time')
    }
    if (e.kind === 'restart') restarted = true
    if (restarted && !startsAgain && e.kind === 'offer') assert.ok(!running.has(attempt(e)), 'I6 re-offered started run')
    if (e.kind === 'grace') {
      assert.equal(s.results().find(r => attempt(r) === attempt(e))?.outcome, e.expected, 'I7 outcome changed')
    }
  }
  if (restarted) assert.deepEqual(s.persistedRuns().map(attempt).sort(), submitted, 'I6 lost run')
  for (const id of s.convIds()) {
    const ids = ps => ps.map(p => p.messageId).sort()
    assert.deepEqual(ids(s.promptsReceived(id)), ids(s.acceptedPrompts(id)), 'I8 prompt delivery')
    for (const part of s.opencodeParts(id).filter(p => p.final && !(forged && p.part.text === 'forged'))) {
      const stored = s.storedParts(id).find(p => p.partId === part.partId && p.rev === part.rev)
      assert.ok(stored, `I9 missing ${id}/${part.partId}`)
      const { writer, ...body } = stored
      assert.deepEqual(body, part, `I9 corrupt ${id}/${part.partId}`)
    }
  }
  assert.equal(s.spawnCount(), 0, 'I10 coordinator child processes')
}
