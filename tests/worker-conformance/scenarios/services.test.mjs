import assert from 'node:assert/strict'
import { scenario } from '../harness/stack.mjs'

scenario('wake-prompt', async s => {
  await s.sleepWorker('w1')
  await s.prompt('chat', 'wake')
  await s.settle()
  assert.equal(s.linkState('w1'), 'online')
  assert.equal(s.promptsReceived('chat').length, 1)
}, { needs: 'wake' })

for (const gap of [false, true]) {
  scenario(gap ? 'pty-gap' : 'pty-replay', async s => {
    const id = await s.openPty({ cmd: 'sh', cols: 80, rows: 24 })
    const { offset } = await s.ptyRead(id)
    await s.ptyWrite(id, `read trigger; head -c ${gap ? 300000 : 128} /dev/zero | tr '\\0' x; echo END\n`)
    await s.disconnect('w1', 5000)
    await s.ptyTrigger(id) // worker-local fixture releases read while disconnected
    await s.advance(5100)
    const replay = await s.ptyRead(id, offset)
    assert.equal(Boolean(replay.gap), gap)
    if (!gap) assert.match(replay.text, /x{128}END/)
    await s.ptyWrite(id, 'echo still-$$\n')
    assert.match((await s.ptyRead(id)).text, /still-\d+/)
  }, { needs: 'pty' })
}

scenario('exec-cache', async s => {
  s.fault({ type: 'exec', dir: 'W2C', action: 'drop' })
  const res = await s.exec({ execId: 'retry', command: 'echo hit >> hits; wc -l < hits' })
  assert.equal(res.stdout.trim(), '1')
  assert.equal(s.sent('exec').filter(f => f.dir === 'C2W' && f.body.execId === 'retry').length, 2)
}, { needs: 'exec' })

scenario('version-update', async s => {
  await s.setBuild('w1', '0.1.0', { min: '1.0.0', max: '1.9.0', desired: '1.1.0' })
  await s.settle()
  const hellos = s.sent('hello').map(f => f.body.build)
  assert.ok(hellos.includes('0.1.0'))
  assert.equal(hellos.at(-1), '1.1.0')
  assert.equal(s.claimsForBuild('0.1.0'), 0)
}, { needs: 'realProcesses' })

scenario('no-shared-paths', async s => {
  assert.equal(await s.workerPathVisible(), false)
  await s.submitJob()
  await s.settle()
  assert.equal(s.results()[0].outcome, 'done')
  assert.deepEqual(s.coordinatorWorkerPathReads(), [])
}, { needs: 'separateContainer' })
