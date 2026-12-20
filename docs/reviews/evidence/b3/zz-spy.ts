// Review-only spy plugin: per setup, log exit listeners; read the event stream and log which setup saw events of which folder;
// on demand, time bun:jsc heapStats() after allocating a large heap.
import { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"

const out = (o: any) => { if (process.env.SPY_FILE) appendFileSync(process.env.SPY_FILE, JSON.stringify(o) + "\n") }
let gen = 0
const g: any = globalThis
g.__spyHold ??= []

export default Plugin.define({
  id: "zz.spy",
  async setup(ctx: any) {
    const mine = ctx?.location?.directory
    const myGen = ++gen
    out({ k: "setup", dir: mine, gen: myGen, exitListeners: process.listenerCount("exit"), rss: process.memoryUsage().rss })
    void (async () => {
      try {
        const stream = await ctx.event.subscribe()
        for await (const ev of stream) {
          const d = ev?.data?.location?.directory ?? ev?.data?.info?.location?.directory ?? null
          if (String(ev?.type).startsWith("session.created") || String(ev?.type) === "zz") out({ k: "ev", reader: mine, type: ev?.type, evDir: d })
        }
        out({ k: "ended", reader: mine })
      } catch (e: any) { out({ k: "stream_error", reader: mine, msg: String(e?.message ?? e) }) }
    })()
    if (process.env.SPY_HEAP === "1" && myGen === 1 && !g.__spyHeapDone) {
      g.__spyHeapDone = true
      setTimeout(async () => {
        const jsc: any = await import("bun:jsc")
        const time = (label: string) => {
          const t0 = performance.now(); const s = jsc.heapStats(); const ms = performance.now() - t0
          out({ k: "heap", label, ms: Math.round(ms), objectCount: s.objectCount, heapSize: s.heapSize, rss: process.memoryUsage().rss })
        }
        time("baseline"); time("baseline2")
        for (const step of [5_000_000, 10_000_000, 15_000_000, 15_000_000]) {
          const arr = new Array(step)
          for (let i = 0; i < step; i++) arr[i] = { a: i, b: "x" + (i % 1000), c: [i] }
          g.__spyHold.push(arr)
          time(`+${step}`)
        }
        out({ k: "heapdone" })
      }, 100)
    }
  },
})
