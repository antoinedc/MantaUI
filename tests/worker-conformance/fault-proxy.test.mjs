import { once } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
import WebSocket, { WebSocketServer } from 'ws'
import { faultProxy } from '../../scripts/worker/fault-proxy.mjs'

test('seed 42: loss, duplication and delay through real sockets', { timeout: 5000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => server.close())
  const proxy = await faultProxy({ target: `ws://127.0.0.1:${server.address().port}/worker/v1`, seed: 42 })
  t.after(() => proxy.close())
  const connected = once(server, 'connection')
  const client = new WebSocket(proxy.url, 'manta-worker.1', { headers: { authorization: 'Worker test' } })
  t.after(() => client.terminate())
  const received = [], replies = []
  client.on('message', data => replies.push(JSON.parse(data).n))
  const [upstream, req] = await connected
  assert.equal(req.headers.authorization, 'Worker test')
  assert.equal(upstream.protocol, 'manta-worker.1')
  const done = Promise.withResolvers()
  upstream.on('message', data => {
    received.push(JSON.parse(data).n)
    if (received.length === 4) {
      upstream.send(JSON.stringify({ type: 'pong', n: 5 }))
      upstream.send(JSON.stringify({ type: 'pong', n: 6 }))
    }
  })
  client.on('message', () => { if (replies.length === 2) done.resolve() })
  proxy.fault({ action: 'drop', type: 'ping', probability: 0.5 })
  proxy.fault({ action: 'duplicate', type: 'ping' })
  proxy.fault({ action: 'delay', type: 'ping', ms: 30 })
  proxy.fault({ action: 'reorder', dir: 'C2W' })
  for (let n = 1; n <= 4; n++) client.send(JSON.stringify({ type: 'ping', n }))
  await done.promise
  assert.deepEqual(received, [2, 2, 4, 3])
  assert.deepEqual(replies, [6, 5])
  assert.deepEqual(proxy.counts, { drop: 1, duplicate: 1, delay: 1, reorder: 1, cut: 0 })
  const closed = once(client, 'close')
  proxy.fault({ action: 'cut', dir: 'W2C' })
  client.send('{"type":"ping"}')
  await closed
  assert.equal(proxy.counts.cut, 1)
})
