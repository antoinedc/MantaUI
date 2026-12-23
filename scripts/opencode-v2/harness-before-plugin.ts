// Harness-only companion plugin (NOT shipped). Loaded FIRST (`000-…`; hooks run in plugin order): records the sha256 of each OpenAI
// request body as OpenCode built it, before any plugin under test. $MANTA_BEFORE_FILE.
import { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { appendFileSync } from "node:fs"

export default Plugin.define({
  id: "harness.before",
  async setup(ctx: any) {
    const out = process.env.MANTA_BEFORE_FILE
    if (!out) return
    await ctx.session.hook(
      "http.request",
      async (event: any) => {
        const bytes = new Uint8Array(await event.request.clone().arrayBuffer())
        appendFileSync(out, JSON.stringify({ sha256: createHash("sha256").update(bytes).digest("hex") }) + "\n")
      },
      { providerID: "openai" },
    )
  },
})
