// Harness-only, fail-closed provider guard. Never installed on the live box.
import { Plugin } from "@opencode/plugin";
import { appendFileSync } from "node:fs";
import { checkOpenaiRequest, checkOpenaiResponse, decodeOpenaiBody, OPENAI_REQUESTS_PER_SESSION } from "./proactive-openai.mjs";
import { createCredentialReader } from "./seat-lib/creds.ts";
import { createSeatResolver } from "./seat-lib/seats.ts";
import { codexHeaders } from "./seat-lib/codex.ts";

export default Plugin.define({
  id: "harness.recording-openai",
  async setup(ctx: any) {
    const counts = new Map<string, number>();
    const credentials = createCredentialReader();
    const resolver = createSeatResolver({ fetch, base: () => process.env.MANTA_ACCOUNTS_SERVER!, token: () => process.env.MANTA_BOX_TOKEN! });
    for (const provider of ["openai", "anthropic", "astra"]) {
      await ctx.session.hook("http.request", async (event: any) => {
        let stage = "destination";
        try {
        const request: Request = event.request;
        checkOpenaiRequest(provider, request.url, "gpt-6.1-sol");
        appendFileSync(process.env.OPENAI_REPLAY_RECORDING!, JSON.stringify({ phase: "request-hook", sessionID: event.sessionID, provider, url: request.url, encoding: request.headers.get("content-encoding") }) + "\n");
        let body;
        stage = "body";
        try { body = decodeOpenaiBody(await request.clone().arrayBuffer(), request.headers.get("content-encoding")); }
        catch { throw new Error("OpenAI replay request body is not JSON; refused before send"); }
        checkOpenaiRequest(provider, request.url, body.model);
        const session = String(event.sessionID);
        const count = (counts.get(session) ?? 0) + 1;
        if (count > OPENAI_REQUESTS_PER_SESSION) throw new Error("OpenAI replay request budget exceeded");
        counts.set(session, count);
        stage = "seat-resolution";
        const selected = await resolver.seatFor("codex", { sessionID: session, model: body.model });
        if (!selected.ok || selected.result.live || !selected.result.seatId) throw new Error("Replay requires an existing usable Codex seat; no live/API fallback");
        const seat = selected.result;
        stage = "seat-credential";
        const identity = credentials.readSeat("codex", seat.credentialFile);
        if (!identity?.accountId || !Number.isFinite(identity.expiresAt) || identity.expiresAt! - Date.now() < 20 * 60_000) throw new Error("Codex seat unavailable or expiring; replay never refreshes credentials");
        // Same production identity rewrite as normal jobs. No credential copied into sandbox auth.
        stage = "identity-rewrite";
        event.request = new Request(request, { headers: codexHeaders(request.headers, identity) });
        // No headers, credentials, or prompt bodies in transport evidence.
        appendFileSync(process.env.OPENAI_REPLAY_RECORDING!, JSON.stringify({ sessionID: session, provider, url: request.url, model: body.model, request: count, seatId: seat.seatId, auth: "codex-subscription" }) + "\n");
        } catch {
          appendFileSync(process.env.OPENAI_REPLAY_RECORDING!, JSON.stringify({ sessionID: event.sessionID, phase: "refused", stage }) + "\n");
          throw new Error(`Codex replay refused at ${stage}; no request fallback`);
        }
      }, { providerID: provider });
      await ctx.session.hook("http.response", async (event: any) => {
        const status = event.response.status;
        const record = { sessionID: event.sessionID, provider, status,
          ...(status >= 200 && status < 300 ? { responseModel: checkOpenaiResponse(await event.response.clone().text()) } : {}) };
        appendFileSync(process.env.OPENAI_REPLAY_RECORDING!, JSON.stringify(record) + "\n");
      }, { providerID: provider });
    }
  },
});
