// Harness-only companion plugin (NOT shipped). Loaded LAST (`zzz-…`): after the capture plugin
// has recorded the FINAL outgoing OpenAI request, it re-points the request at the local
// recording server ($MANTA_OPENAI_REDIRECT), so a ChatGPT-Codex request (hard-coded to
// chatgpt.com) never leaves the machine. The path and body are kept; the authorization header
// is dropped (a fake token must not even go to loopback).
import { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { appendFileSync } from "node:fs"

export default Plugin.define({
  id: "harness.openai-redirect",
  async setup(ctx: any) {
    const to = process.env.MANTA_OPENAI_REDIRECT
    if (!to) return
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
          appendFileSync(raw, JSON.stringify({ decodeVia, canCompress: typeof (await import("node:zlib") as any).zstdCompressSync === "function", runtime: (globalThis as any).Bun ? "bun " + (globalThis as any).Bun.version : "node " + process.version, decoded, url: req.url, headers: [...req.headers.keys()].sort(), contentEncoding: req.headers.get("content-encoding"), contentType: req.headers.get("content-type"), bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex"), head: Buffer.from(buf.slice(0, 40)).toString("latin1") }) + "\n")
        }
        const headers = new Headers(req.headers)
        headers.delete("authorization")
        headers.delete("content-length")
        event.request = new Request(`${to}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.clone().text(),
          signal: req.signal,
        })
      },
      { providerID: "openai" },
    )
  },
})
