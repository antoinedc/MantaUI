// `manta-optimizer` — the OpenCode V2 twin of docs/opencode-plugins/manta-optimizer.ts.
// "Sticky trims, priced per model": spec docs/superpowers/specs/2026-10-20-optimizer-sticky-trims.md.
//
//   experimental.chat.messages.transform → ctx.session.hook("context")     (trim)
//   experimental.session.compacting      → ctx.session.hook("compaction")  (constraint pinning)
//
// A trim is STICKY (the exact replacement text per tool-call id is stored in a
// per-session C4 file and replayed byte-for-byte) and the trim set only GROWS when
// re-caching pays for the model in use (lib/plan.ts). With the switch OFF it is
// observe-only: it grows a simulated shadow map for the dashboard but never
// mutates the request. Fail-open everywhere — any throw hands the request on
// unmodified. Nothing installs it yet (Phase 4).

import { Plugin } from "@opencode/plugin";
import { createHandoffNote } from "./lib/handoff-note.ts";
import { createPolicyClient, renderConstraintBlock } from "./lib/policy.ts";
import { createPricesClient } from "./lib/prices.ts";
import { serverBase } from "./lib/server.ts";
import { transformContext } from "./lib/transform.ts";
import { createTrimStore } from "./lib/trims.ts";

export { resolveModel } from "./lib/transform.ts";

/** Setups of THIS module copy (a fresh copy per location boot reads 1: the probe's evidence that plugins are reloaded). */
let moduleGen = 0;

export default Plugin.define({
  id: "manta.optimizer",
  async setup(ctx: any) {
    const gen = ++moduleGen;
    // The plugin-load probe lives in the `manta` plugin (one copy for all three). It never throws; if the file is missing only the probe is lost.
    void import("../manta/lib/loadProbe.ts")
      .then((m) => m.recordPluginLoad("manta.optimizer", ctx, gen))
      .catch((e) => {
        const msg = String((e as any)?.message ?? e); // once per message per process (this module is a new copy per boot, so the memory is on globalThis)
        if ((globalThis as any)[Symbol.for("manta.probe-import-error")] !== msg) console.log(`[manta-optimizer] plugin_load_probe_error ${JSON.stringify({ msg })}`);
        (globalThis as any)[Symbol.for("manta.probe-import-error")] = msg;
      });
    // Plugins are instantiated PER LOCATION, so `ctx.location.directory` is this
    // instance's project directory (verified on 2.0.30). Fallback for a
    // location-less context: the session record's `location.directory`, cached per
    // session. It lets the server apply the per-repo tuner table to the policy.
    const sessionDirs = new Map<string, string>();
    let currentSession = "";
    const directory = (): string | undefined => {
      const d = ctx?.location?.directory;
      if (typeof d === "string" && d !== "") return d;
      return currentSession ? sessionDirs.get(currentSession) : undefined;
    };
    const learnDirectory = (sessionID: string) => {
      if (typeof ctx?.location?.directory === "string" && ctx.location.directory !== "") return;
      if (sessionDirs.has(sessionID)) return;
      sessionDirs.set(sessionID, ""); // one lookup per session
      void Promise.resolve()
        .then(() => ctx.session.get({ sessionID }))
        .then((r: any) => {
          const d = (r?.data ?? r)?.location?.directory;
          if (typeof d === "string" && d !== "") sessionDirs.set(sessionID, d);
        })
        .catch(() => {});
    };

    const base = () => serverBase();
    const server = createPolicyClient({ fetch: (...args) => fetch(...args), base, directory });
    const prices = createPricesClient({ fetch: (...args) => fetch(...args), base });
    const trims = createTrimStore();
    const handoffNote = createHandoffNote({
      policies: server,
      state: ((globalThis as any)[Symbol.for("manta.optimizer.handoff-notes")] ??= new Map()), // once per process: an unloaded folder forgets nothing
    });
    prices.refreshIfDue(); // warm the price map before the first request

    await ctx.session.hook("context", (event: any) => {
      try {
        const sessionID: string = typeof event?.sessionID === "string" ? event.sessionID : "";
        if (sessionID) {
          currentSession = sessionID;
          learnDirectory(sessionID);
        }
        transformContext(
          { policies: server, prices, trims, report: (sid, body) => server.reportCounterfactual(sid, body) },
          event,
        );
      } catch {
        /* fail open — a trimming bug must degrade to "we did not trim", never a broken turn */
      }
      // AFTER the trim: the boundary the planner records is of the untouched input,
      // so the appended note must not exist yet. createHandoffNote never throws.
      handoffNote(event);
    });

    // GUARDRAIL (BET-1346): constraint injection ships behind
    // scripts/optimizer/retention-eval.mjs (30/30, run by hand, not part of npm test).
    // V1 appended the block to the compaction PROMPT; V2 appends its own summary
    // prompt AFTER hooks run, so the block rides as an extra system entry instead —
    // append ONLY, never replace what OpenCode would have said.
    await ctx.session.hook("compaction", (event: any) => {
      try {
        const sessionID: string = typeof event?.sessionID === "string" ? event.sessionID : "";
        if (!sessionID || !Array.isArray(event?.system)) return;
        const constraints = server.resolveConstraints(sessionID);
        const block = renderConstraintBlock(constraints).trim();
        if (block !== "") event.system.push({ type: "text", text: block });
      } catch {
        /* fail open — hand the request through untouched */
      }
    });
  },
});
