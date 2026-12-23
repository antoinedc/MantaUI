import assert from 'node:assert/strict'
import { check } from './invariants.mjs'

// Adapter contract: export capabilities and async create({workers, slots, seed,
// capBytes?}). Operations are awaitable; observations are synchronous snapshots.
// See adapters/README.md for the event schema and fixture semantics.
const operations = `submitJob prompt stop pause continue revoke disconnect kill
  killOpencode restartCoordinator advance openPty ptyWrite ptyRead exec settle
  reach flush fault injectResult producePart compact probe close`
const observations = `results starts appliedFrames storedParts opencodeParts
  promptsReceived spawnCount attempts journalled events persistedRuns convIds
  acceptedPrompts sent trail gaps duplicates linkState`

export const scenarios = []
export function scenario(name, run, { needs, ...config } = {}) {
  assert.ok(!scenarios.some(s => s.name === name), `duplicate scenario ${name}`)
  scenarios.push({ name, run, needs, config: { workers: 1, slots: 1, ...config } })
}

export async function exercise(adapter, spec, seed) {
  let s
  try {
    s = await adapter.create({ ...spec.config, seed })
    for (const key of `${operations} ${observations}`.split(/\s+/)) {
      assert.equal(typeof s[key], 'function', `missing Stack.${key}`)
    }
    assert.deepEqual(s.capabilities, adapter.capabilities)
    await spec.run(s, seed)
    check(s, spec.config)
  } catch (error) {
    throw new Error(`${spec.name} seed=${seed}: ${error.stack}\ntrail: ${s?.trail?.().join(' ') ?? 'creation'}`, { cause: error })
  } finally {
    await s?.close?.()
  }
}
