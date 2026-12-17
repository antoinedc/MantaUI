// Harness-only plugin (NOT shipped). It re-points every OpenCode Go model request
// (https://opencode.ai/inference/go/...) at the local mock Go server named by
// $MANTA_GO_REDIRECT, so a sandboxed opencode never reaches the real service.
// The path, query, body and headers are kept — including the Authorization header,
// which carries only the FAKE key and goes to loopback — so the mock can check that
// the key stored through Manta's connect flow is the one opencode sends.
//
// Hooks only the `opencode-go` provider, so nothing else is touched.
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "harness.go-redirect",
  async setup(ctx: any) {
    const to = process.env.MANTA_GO_REDIRECT
    if (!to) return
    await ctx.session.hook(
      "http.request",
      async (event: any) => {
        const req: Request = event.request
        const u = new URL(req.url)
        if (u.hostname !== "opencode.ai" || !u.pathname.startsWith("/inference/go/")) return
        const headers = new Headers(req.headers)
        headers.delete("content-length")
        event.request = new Request(`${to}${u.pathname}${u.search}`, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.clone().text(),
          signal: req.signal,
        })
      },
      { providerID: "opencode-go" },
    )
  },
})
