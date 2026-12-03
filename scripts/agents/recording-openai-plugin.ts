// Harness-only, fail-closed provider guard. Never installed on the live box.
import { Plugin } from "@opencode/plugin";
import { appendFileSync } from "node:fs";
import { checkOpenaiRequest, checkOpenaiResponse, decodeOpenaiBody, OPENAI_REQUESTS_PER_SESSION } from "./proactive-openai.mjs";

export default Plugin.define({
  id: "harness.recording-openai",
  async setup(ctx: any) {
    const counts = new Map<string, number>();
    for (const provider of ["openai", "anthropic", "astra"]) {
      await ctx.session.hook("http.request", async (event: any) => {
        const request: Request = event.request;
        checkOpenaiRequest(provider, request.url, "gpt-6.1-sol");
        appendFileSync(process.env.OPENAI_REPLAY_RECORDING!, JSON.stringify({ phase: "request-hook", sessionID: event.sessionID, provider, url: request.url, encoding: request.headers.get("content-encoding") }) + "\n");
        let body;
        try { body = decodeOpenaiBody(await request.clone().arrayBuffer(), request.headers.get("content-encoding")); }
        catch { throw new Error("OpenAI replay request body is not JSON; refused before send"); }
        checkOpenaiRequest(provider, request.url, body.model);
        const session = String(event.sessionID);
        const count = (counts.get(session) ?? 0) + 1;
        if (count > OPENAI_REQUESTS_PER_SESSION) throw new Error("OpenAI replay request budget exceeded");
        counts.set(session, count);
        // No headers, credentials, or prompt bodies in transport evidence.
        appendFileSync(process.env.OPENAI_REPLAY_RECORDING!, JSON.stringify({ sessionID: session, provider, url: request.url, model: body.model, request: count }) + "\n");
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
