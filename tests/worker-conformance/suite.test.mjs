// The suite as part of `npm test`: a few seeds. Before a change to the protocol package: `run.mjs --seeds 200` and `mutations.mjs`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('every conformance scenario, 5 seeds', { timeout: 300000 }, () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./run.mjs', import.meta.url)), '--seeds', '5'], { encoding: 'utf8', maxBuffer: 1 << 28 })
  assert.equal(r.status, 0, `${r.stdout.split('\n').filter(l => /[1-9]\d* failed$/.test(l)).join('\n')}\n${r.stderr.slice(0, 3000)}`)
})
