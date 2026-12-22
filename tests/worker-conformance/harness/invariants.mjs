import assert from 'node:assert/strict'

const attempt = r => `${r.jobId}/${r.attempt}`
const durable = f => `${f.workerId}/${f.seq}/${f.id}`

// All ledgers are append-only and outlive both processes. Never derive expectations
// from the post-recovery coordinator database or the post-trim journal.
export function check(s, { slots }) {
  const started = s.starts().map(attempt)
  assert.equal(new Set(started).size, started.length, 'I1 duplicate start')
  const submitted = s.attempts().map(attempt).sort()
  assert.deepEqual(s.results().map(attempt).sort(), submitted, 'I2 parent deliveries')
  const seq = new Map()
  for (const f of s.journalled()) {
    assert.equal(f.seq, (seq.get(f.workerId) ?? 0) + 1, 'I3 journal sequence')
    seq.set(f.workerId, f.seq)
  }
  assert.deepEqual(s.appliedFrames().map(durable).sort(), s.journalled().map(durable).sort(), 'I3 durable applications')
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
    if (restarted && e.kind === 'offer') assert.ok(!running.has(attempt(e)), 'I6 re-offered started run')
    if (e.kind === 'grace') {
      assert.equal(s.results().find(r => attempt(r) === attempt(e))?.outcome, e.expected, 'I7 outcome changed')
    }
  }
  if (restarted) assert.deepEqual(s.persistedRuns().map(attempt).sort(), submitted, 'I6 lost run')
  for (const id of s.convIds()) {
    const ids = ps => ps.map(p => p.messageId).sort()
    assert.deepEqual(ids(s.promptsReceived(id)), ids(s.acceptedPrompts(id)), 'I8 prompt delivery')
    for (const part of s.opencodeParts(id).filter(p => p.final)) {
      const stored = s.storedParts(id).find(p => p.partId === part.partId && p.rev === part.rev)
      assert.deepEqual(stored, part, `I9 missing/corrupt ${id}/${part.partId}`)
    }
  }
  assert.equal(s.spawnCount(), 0, 'I10 coordinator child processes')
}
