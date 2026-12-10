// Spike plugin (NOT shipped). Token optimisation spec step 1: can the `context` hook remove tool definitions from
// the request? Registers two tools (keep_me, drop_me), logs the shape of `event.tools`, and removes `drop_me`
// (with `delete event.tools.drop_me` when $SCOPE_MODE is "delete", by reassigning `event.tools` when it is "assign", and not at all when it is "noop".
import { Plugin } from "@opencode/plugin"
import { appendFileSync } from "node:fs"

const out = process.env.SCOPE_LOG
const log = (rec: Record<string, unknown>) => out && appendFileSync(out, JSON.stringify({ t: Date.now(), ...rec }) + "\n")
const mode = process.env.SCOPE_MODE ?? "splice"

export default Plugin.define({
  id: "spike.tool-scope",
  async setup(ctx: any) {
    await ctx.tool.transform((editor: any) => {
      for (const name of ["keep_me", "drop_me"]) {
        editor.add({
          name,
          description: `spike tool ${name}`,
          input: { type: "object", properties: {} },
          options: { codemode: false },
          async execute() {
            return { content: "ok" }
          },
        })
      }
    })
    await ctx.session.hook("context", async (event: any) => {
      const tools = event.tools
      log({
        what: "context",
        sessionID: event.sessionID,
        agent: event.agent,
        toolsType: Array.isArray(tools) ? "array" : typeof tools,
        toolsLen: Array.isArray(tools) ? tools.length : null,
        toolKeys: Array.isArray(tools) ? tools.slice(0, 3).map((t: any) => Object.keys(t ?? {})) : tools && typeof tools === "object" ? Object.keys(tools).slice(0, 10) : null,
        valueKeysOfOne: tools && typeof tools === "object" ? Object.keys(tools[Object.keys(tools)[0]] ?? {}) : null,
      })
      // 2.0.30: `event.tools` is an OBJECT keyed by tool name, not an array (first run of this spike)
      if (tools && typeof tools === "object" && !Array.isArray(tools)) {
        if (mode === "noop") {
          /* log only: the permission probe wants the request exactly as OpenCode built it */
        } else if (mode === "delete") delete tools.drop_me
        else event.tools = Object.fromEntries(Object.entries(tools).filter(([k]) => k !== "drop_me"))
      }
    })
  },
})
