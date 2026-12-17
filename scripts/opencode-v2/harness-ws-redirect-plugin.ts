// Harness-only companion plugin (NOT shipped). Re-points OpenCode's OpenAI Responses WebSocket handshake at the local mock
// ($MANTA_WS_REDIRECT, e.g. ws://127.0.0.1:PORT) so nothing reaches chatgpt.com, and writes the SHAPE of every `experimental.ws.*`
// event (never a token) to $MANTA_WS_SHAPES so the e2e can see what the pinned binary hands a frame hook.
// It must load AFTER manta-claude-max (the e2e names it `zzz-…`): the seat is matched on the real chatgpt.com URL, so the redirect
// comes second, and it does not touch the headers.
import { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"

export default Plugin.define({
  id: "harness.ws-redirect",
  async setup(ctx: any) {
    const to = process.env.MANTA_WS_REDIRECT
    const shapes = process.env.MANTA_WS_SHAPES
    if (!to) return
    const note = (hook: string, event: any) => {
      if (!shapes) return
      const f = event?.frame
      appendFileSync(shapes, JSON.stringify({ hook, keys: Object.keys(event ?? {}).sort(), frameType: f === null ? "null" : f instanceof Uint8Array ? "Uint8Array" : typeof f, sessionID: typeof event?.sessionID, kind: event?.kind, agent: event?.agent, model: event?.model, frameHead: typeof f === "string" ? f.slice(0, 60) : null }) + "\n")
    }
    await ctx.session.hook(
      "experimental.ws.handshake",
      (event: any) => {
        note("handshake", event)
        const u = new URL(String(event.url))
        event.url = `${to}${u.pathname}${u.search}`
        // The headers are left exactly as the plugins before this one (manta-claude-max signs the seat) set them: the mock records them.
      },
      { providerID: "openai" },
    )
    for (const hook of ["experimental.ws.send", "experimental.ws.receive"]) {
      await ctx.session.hook(hook, (event: any) => note(hook.split(".").pop() as string, event), { providerID: "openai" })
    }
  },
})
