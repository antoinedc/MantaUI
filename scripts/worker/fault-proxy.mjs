import { once } from 'node:events'
import WebSocket, { WebSocketServer } from 'ws'
import { faultTransport } from '../../tests/worker-conformance/harness/faultTransport.mjs'

// One test listener per worker; keep the fault stream across reconnects.
export async function faultProxy({ target, seed, workerId = 'w1', host = '127.0.0.1' }) {
  const server = new WebSocketServer({ host, port: 0 })
  const timers = new Set(), sockets = new Set()
  const transport = faultTransport({ seed, schedule(ms, fn) {
    const timer = setTimeout(() => { timers.delete(timer); fn() }, ms)
    timers.add(timer)
  }, onCut() {
    for (const socket of sockets) socket.terminate()
  } })
  server.on('connection', (worker, req) => {
    const headers = req.headers.authorization ? { authorization: req.headers.authorization } : {}
    const upstream = new WebSocket(target, worker.protocol || [], { headers })
    worker.pause()
    upstream.once('open', () => worker.resume())
    function pipe(src, dest, dir) {
      sockets.add(src)
      src.on('error', () => dest.terminate())
      src.on('close', (code, reason) => {
        sockets.delete(src)
        if (dest.readyState === WebSocket.OPEN && (code === 1000 || code >= 3000)) dest.close(code, reason)
        else if (dest.readyState < WebSocket.CLOSING) dest.terminate()
      })
      src.on('message', (data, binary) => {
        let type
        try { type = JSON.parse(data).type } catch { type = 'invalid' }
        transport.send(workerId, dir, type, () => {
          if (dest.readyState === WebSocket.OPEN) dest.send(data, { binary })
        })
      })
    }
    pipe(worker, upstream, 'W2C')
    pipe(upstream, worker, 'C2W')
  })
  await once(server, 'listening')
  return {
    url: `ws://${host}:${server.address().port}/worker/v1`, fault: transport.fault, counts: transport.counts,
    cut: () => transport.cut(workerId),
    async close() {
      for (const timer of timers) clearTimeout(timer)
      transport.cut(workerId)
      await new Promise(resolve => server.close(resolve))
    },
  }
}
