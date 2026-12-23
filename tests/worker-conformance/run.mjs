import '../../scripts/testSandbox.mjs'
import { parseArgs } from 'node:util'
import { exercise, scenarios } from './harness/stack.mjs'
import './scenarios/jobs.test.mjs'
import './scenarios/journal.test.mjs'
import './scenarios/recovery.test.mjs'
import './scenarios/services.test.mjs'
import './scenarios/edges.test.mjs'

const { values } = parseArgs({ options: {
  adapter: { type: 'string', default: 'reducers' }, seeds: { type: 'string', default: '50' },
  only: { type: 'string' }, list: { type: 'boolean' },
  bail: { type: 'boolean' }, // the first failing seed of a scenario is enough (mutations.mjs)
} })
const count = Number(values.seeds)
if (!Number.isSafeInteger(count) || count < 1 || !/^[a-z0-9-]+$/.test(values.adapter)) throw Error('invalid adapter or seeds')
const selected = scenarios.filter(s => !values.only || s.name === values.only)
if (!selected.length) throw Error(`unknown scenario: ${values.only}`)
let finished = false
process.on('exit', () => {
  if (finished) return
  console.error('the run did not reach its end: a scenario is waiting for something that never comes')
  process.exitCode = 1
})
const adapter = await import(`./adapters/${values.adapter}.mjs`)
for (const spec of selected) {
  if (spec.needs && !adapter.capabilities[spec.needs]) {
    console.log(`${spec.name}: skipped — needs ${spec.needs} (U14)`)
    continue
  }
  if (values.list) { console.log(spec.name); continue }
  let failed = 0
  for (let seed = 1; seed <= count; seed++) {
    try { await exercise(adapter, spec, seed) }
    catch (error) {
      if (!failed++) console.error(error.message)
      process.exitCode = 1
      if (values.bail) break
    }
  }
  console.log(`${spec.name}: ${count - failed} passed / ${failed} failed`)
}
finished = true
console.log(process.exitCode ? 'FAILED' : 'all scenarios passed')
