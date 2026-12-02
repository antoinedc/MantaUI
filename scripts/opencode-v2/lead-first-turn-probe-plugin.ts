// Harness-only plugin (NOT shipped), for lead-first-turn.e2e.mjs. In every `context` hook call it records, for the session being
// prompted, whether the user's newest message is already (a) in the hook's own `event.messages` and (b) in the session's timeline as
// the box reads it over HTTP (`GET /api/session/{id}/message?type=user`) — the read manta-server's lead-brief classification makes.
// Writes JSONL to $PROBE_LOG; the box URL and credentials come from the JSON file $PROBE_CFG (known only after the sandbox started).
import { Plugin } from "@opencode/plugin"
import { appendFileSync, readFileSync } from "node:fs"

const log = (rec: Record<string, unknown>) => process.env.PROBE_LOG && appendFileSync(process.env.PROBE_LOG, JSON.stringify({ t: Date.now(), ...rec }) + "\n")

export default Plugin.define({
  id: "harness.lead-first-turn",
  async setup(ctx: any) {
    await ctx.session.hook("context", async (event: any) => {
      try {
        const cfg = JSON.parse(readFileSync(process.env.PROBE_CFG as string, "utf8")) as { url: string; auth: string; marker: string }
        const inMessages = JSON.stringify(event.messages ?? []).includes(cfg.marker)
        const res = await fetch(`${cfg.url}/api/session/${event.sessionID}/message?type=user&order=desc&limit=10`, { headers: { authorization: cfg.auth } })
        const body: any = await res.json()
        const inTimeline = JSON.stringify(body?.data ?? []).includes(cfg.marker)
        log({ what: "context", sessionID: event.sessionID, messages: (event.messages ?? []).length, inMessages, httpStatus: res.status, inTimeline })
      } catch (e: any) {
        log({ what: "context.error", msg: String(e?.message ?? e) })
      }
    })
  },
})
