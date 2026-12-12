// Harness-only companion plugin (NOT shipped). Loaded FIRST (`aa-…`) when gpt62-body.e2e.mjs runs with --reject-developer.
// OpenCode hands every http.response hook the FINAL request (the one `zzz-harness-openai-redirect` made), not the one the plugin under
// test registered state under. This hook runs before that plugin's own and puts the original Request back, so the plugin under test
// sees what it would see in production (where no plugin replaces its request).
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "harness.restore-request",
  async setup(ctx: any) {
    if (process.env.MANTA_OPENAI_REDIRECT_RESTORE !== "1") return
    for (const providerID of ["openai"]) {
      await ctx.session.hook(
        "http.response",
        async (event: any) => {
          const originals: WeakMap<Request, Request> | undefined = (globalThis as any).__mantaRedirectOriginals
          const original = originals?.get(event.request)
          if (original) event.request = original
        },
        { providerID },
      )
    }
  },
})
