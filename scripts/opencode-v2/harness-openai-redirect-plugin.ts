// Harness-only companion plugin (NOT shipped). Loaded LAST (`zzz-…`): after the capture plugin
// has recorded the FINAL outgoing OpenAI request, it re-points the request at the local
// recording server ($MANTA_OPENAI_REDIRECT), so a ChatGPT-Codex request (hard-coded to
// chatgpt.com) never leaves the machine. The path and body are kept; the authorization header
// is dropped (a fake token must not even go to loopback).
import { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"

export default Plugin.define({
  id: "harness.openai-redirect",
  async setup(ctx: any) {
    const to = process.env.MANTA_OPENAI_REDIRECT
    if (!to) return
    // The response hook is handed the FINAL request (this plugin's replacement), not the one an earlier plugin registered its
    // state under. The companion `aa-harness-restore.ts` (loaded FIRST, so its response hook runs first) puts the original back
    // from this map when MANTA_OPENAI_REDIRECT_RESTORE=1, so that plugin's response hook finds it.
    const originals: WeakMap<Request, Request> = ((globalThis as any).__mantaRedirectOriginals ??= new WeakMap())
    if (process.env.MANTA_OPENAI_REDIRECT_RESTORE === "1") {
      // A plugin's own resend (manta-claude-max's fallback after a 400) is a plain `fetch` of the original URL, which no http.request
      // hook sees: re-point it at the recorder too, so it never leaves the machine. OpenCode's own sends do not use this global.
      const realFetch = globalThis.fetch.bind(globalThis)
      ;(globalThis as any).fetch = async (input: any, init?: any) => {
        const req = new Request(input, init)
        const u = new URL(req.url)
        if (u.hostname !== "chatgpt.com" && u.hostname !== "api.openai.com") return realFetch(req)
        const headers = new Headers(req.headers)
        headers.delete("authorization")
        headers.delete("content-length")
        const hasBody = req.method !== "GET" && req.method !== "HEAD"
        return realFetch(`${to}${u.pathname}${u.search}`, { method: req.method, headers, body: hasBody ? new Uint8Array(await req.arrayBuffer()) : undefined, signal: req.signal })
      }
    }
    await ctx.session.hook(
      "http.request",
      async (event: any) => {
        const req: Request = event.request
        const u = new URL(req.url)
        if (u.hostname !== "chatgpt.com" && u.hostname !== "api.openai.com") return
        const raw = process.env.MANTA_RAW_FILE
        if (raw) {
          const buf = new Uint8Array(await req.clone().arrayBuffer())
          let decoded: unknown = null
          let decodeVia = "none"
          try {
            const z: any = await import("node:zlib")
            if (typeof z.zstdDecompressSync === "function") {
              decoded = JSON.parse(Buffer.from(z.zstdDecompressSync(buf)).toString("utf8"))
              decodeVia = "node:zlib"
            } else if ((globalThis as any).Bun?.zstdDecompressSync) {
              decoded = JSON.parse(Buffer.from((globalThis as any).Bun.zstdDecompressSync(buf)).toString("utf8"))
              decodeVia = "Bun"
            }
          } catch (e) {
            decodeVia = `failed: ${String((e as any)?.message ?? e)}`
          }
          appendFileSync(raw, JSON.stringify({ decodeVia, canCompress: typeof (await import("node:zlib") as any).zstdCompressSync === "function", runtime: (globalThis as any).Bun ? "bun " + (globalThis as any).Bun.version : "node " + process.version, decoded, url: req.url, headers: [...req.headers.keys()].sort(), contentEncoding: req.headers.get("content-encoding"), contentType: req.headers.get("content-type"), bytes: buf.length, head: Buffer.from(buf.slice(0, 40)).toString("latin1") }) + "\n")
        }
        const headers = new Headers(req.headers)
        headers.delete("authorization")
        headers.delete("content-length")
        const redirected = new Request(`${to}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.clone().arrayBuffer()), // bytes, not text: a compressed body must reach the recorder intact
          signal: req.signal,
        })
        originals.set(redirected, req)
        event.request = redirected
      },
      { providerID: "openai" },
    )
  },
})
