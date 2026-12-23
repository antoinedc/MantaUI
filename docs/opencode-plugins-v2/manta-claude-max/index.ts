// `manta-claude-max` — the OpenCode V2 plugin that makes OpenCode talk to
// Anthropic as Claude Code on the user's Claude Max subscription (no API key),
// and routes each conversation to its Manta account seat. One plugin for both
// jobs, because both are decisions about the same outgoing request.
//
//   M1/R4  provider usable with no API key ........ ctx.provider.transform
//   M5     Claude Code identity in the system prompt  ctx.session.hook("context" | "compaction" | "generate" | "title")
//   M2-M4, M6, seats, refresh, M7 ................... ctx.session.hook("http.request" / "http.response")
//   R1     response un-prefix at SSE event boundaries lib/sse.ts
//   R2     body cloned once, Request rebuilt ......... lib/exchange.ts
//
// Nothing installs this yet — Phase 4 copies the directory into
// $XDG_CONFIG_HOME/opencode/plugins/manta-claude-max/. Refresh is NEVER done
// here: manta-server refreshes seats (`POST /api/accounts/refresh`) and the
// `claude` CLI owns the live login; this plugin only re-reads the files.
//
// On a box with Claude seats a request is NEVER signed by OpenCode's own stored
// Anthropic key: with no usable seat the plugin strips the credentials and answers
// with a clear Manta error (see lib/exchange.ts). A box with no seats is unchanged.

import { Plugin } from "@opencode/plugin";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SYSTEM_IDENTITY } from "./lib/body.ts";
import { processCodexReasoning } from "./lib/codexReasoning.ts";
import { cliVersion } from "./lib/config.ts";
import { createCredentialReader, liveClaudeCredentialsFile, seatsRootDir } from "./lib/creds.ts";
import { createCacheTtlPolicy, createSessionFactsLookup } from "./lib/cachePolicy.ts";
import { createExchange, createParentLookup } from "./lib/exchange.ts";
import { processFingerprinter } from "./lib/fingerprint.ts";
import { dropForeignReasoning } from "./lib/foreignReasoning.ts";
import { createSeatResolver, serverBase } from "./lib/seats.ts";

// Module level, so it closes over nothing of a setup: the process-wide fingerprinter keeps it for the life of the process.
// Never logs a token — the exchange only ever passes sha12 fingerprints.
const log = (tag: string, fields: Record<string, unknown>) => {
  if (process.env.MANTA_CLAUDE_MAX_DEBUG === "1" || tag.endsWith("_error")) console.log(`[manta-claude-max] ${tag} ${JSON.stringify(fields)}`);
};

const IDENTITY_HOOK_KINDS = ["context", "compaction", "generate", "title"] as const;

/** Is there any Claude credential on this box (the live login or a seat)? */
function haveClaudeCredentials(): boolean {
  if (existsSync(liveClaudeCredentialsFile())) return true;
  try {
    return readdirSync(join(seatsRootDir(), "claude")).length > 0;
  } catch {
    return false;
  }
}

/** Setups of THIS module copy (a fresh copy per location boot reads 1: the probe's evidence that plugins are reloaded). */
let moduleGen = 0;

export default Plugin.define({
  id: "manta.claude-max",
  async setup(ctx: any) {
    const gen = ++moduleGen;
    // The plugin-load probe lives in the `manta` plugin (one copy for all three). It never throws; if the file is missing only the probe is lost.
    void import("../manta/lib/loadProbe.ts")
      .then((m) => m.recordPluginLoad("manta.claude-max", ctx, gen))
      .catch((e) => {
        const msg = String((e as any)?.message ?? e); // once per message per process (this module is a new copy per boot, so the memory is on globalThis)
        if ((globalThis as any)[Symbol.for("manta.probe-import-error")] !== msg) console.log(`[manta-claude-max] plugin_load_probe_error ${JSON.stringify({ msg })}`);
        (globalThis as any)[Symbol.for("manta.probe-import-error")] = msg;
      });
    log("setup", { cliVersion: cliVersion() });

    // The http hooks go FIRST. A reload that re-registers this plugin's hooks leaves a
    // window in which OpenCode sees none and signs with its own stored key; the
    // earlier they are registered, the smaller that window is.
    const fingerprints = processFingerprinter({ log }); // one content-free line per request; ONE recorder for the process (lib/fingerprint.ts)
    const codexReasoning = processCodexReasoning();
    const exchange = createExchange({
      codexReasoning,
      resolver: createSeatResolver({ fetch: (...args) => fetch(...args), base: () => serverBase() }),
      credentials: createCredentialReader(),
      parentOf: createParentLookup((sessionID) => ctx.session.get({ sessionID })),
      // 1-hour cache for conversations, OpenCode's own 5 minutes for background work (lib/cachePolicy.ts)
      cacheTtlFor: createCacheTtlPolicy({ facts: createSessionFactsLookup((sessionID) => ctx.session.get({ sessionID })) }),
      send: (request) => fetch(request),
      log,
      fingerprint: fingerprints.record,
      fingerprintResult: fingerprints.result,
    });

    for (const providerID of ["anthropic", "openai"]) {
      await ctx.session.hook("http.request", (event: any) => exchange.onRequest(event), { providerID });
      await ctx.session.hook("http.response", (event: any) => exchange.onResponse(event), { providerID });
    }

    // M1/R4 — the Anthropic provider is `activation: "auto"` (active only with an
    // API key / connection). Forcing it enabled makes its models selectable with
    // no key at all (no `apiKey:""` sentinel in config); the http hooks above supply
    // the subscription Bearer. The callback is synchronous and REPLAYED on every
    // registry rebuild, so the (cheap, sync) credentials check re-runs each time:
    // a login that appears after startup is picked up without a restart.
    await ctx.provider.transform((editor: any) => {
      if (!editor.get("anthropic") || !haveClaudeCredentials()) return;
      editor.update("anthropic", (provider: any) => {
        provider.activation = "enabled";
      });
    });

    // M5 — Claude Code identity as system[0] on EVERY kind of Anthropic request
    // (a hook registered for one kind does not run for the others).
    for (const kind of IDENTITY_HOOK_KINDS) {
      await ctx.session.hook(
        kind,
        (event: any) => {
          try {
            const system = event.system;
            if (!Array.isArray(system)) return;
            if (system.some((e: any) => typeof e?.text === "string" && e.text.includes(SYSTEM_IDENTITY))) return;
            system.unshift({ type: "text", text: SYSTEM_IDENTITY });
          } catch (e) {
            log("context_error", { msg: String((e as any)?.message ?? e) });
          }
        },
        { providerID: "anthropic" },
      );
      // Reasoning other providers left in a switched conversation's history must not reach Anthropic (lib/foreignReasoning.ts).
      await ctx.session.hook(
        kind,
        (event: any) => {
          try {
            dropForeignReasoning(event.messages);
          } catch (e) {
            log("foreign_reasoning_error", { msg: String((e as any)?.message ?? e) });
          }
        },
        { providerID: "anthropic" },
      );
    }

    // OpenAI reasoning another account refused is left out, and the refused turn is retried once (lib/codexReasoning.ts). Each hook
    // is registered on its own: one this OpenCode does not know must never stop the plugin.
    const reasoningHooks: Record<string, (event: any) => void> = {
      retry: (event) => {
        const added = codexReasoning.onRetry(event);
        if (added !== null) log("foreign_reasoning_refused", { sessionID: event.sessionID, items: added, retry: added > 0 });
      },
    };
    for (const kind of ["context", "compaction", "generate"]) {
      reasoningHooks[kind] = (event) => void codexReasoning.filter(event.sessionID, event.messages, kind);
    }
    for (const [name, handler] of Object.entries(reasoningHooks)) {
      try {
        await ctx.session.hook(
          name,
          (event: any) => {
            try {
              handler(event);
            } catch (e) {
              log("codex_reasoning_error", { name, msg: String((e as any)?.message ?? e) });
            }
          },
          { providerID: "openai" },
        );
      } catch (e) {
        log("reasoning_hook_error", { name, msg: String((e as any)?.message ?? e) });
      }
    }

    // OpenAI's primary requests travel over a WebSocket, which the http hooks never see: the handshake (run before every request)
    // is signed with the conversation's Codex seat, and the frame hooks only log (observation). A hook name this OpenCode does not
    // know must never stop the plugin, so each is registered on its own, the handshake first.
    const wsHooks = {
      "experimental.ws.handshake": (event: any) => exchange.onWsHandshake(event),
      "experimental.ws.send": (event: any) => exchange.onWsSend(event),
      "experimental.ws.receive": (event: any) => exchange.onWsReceive(event),
    };
    for (const [name, handler] of Object.entries(wsHooks)) {
      try {
        await ctx.session.hook(name, handler, { providerID: "openai" });
      } catch (e) {
        log("ws_hook_error", { name, msg: String((e as any)?.message ?? e) });
      }
    }
  },
});
