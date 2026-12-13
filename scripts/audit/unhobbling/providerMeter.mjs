// Eval-only admission ledger. Reserve the entire worst-case length of each provider request before forwarding it;
// release unused allowance only on confirmed terminal usage, not on a timeout or interrupted stream.
import { createServer } from "node:http";
import { once } from "node:events";
import { BudgetExceeded, createBudget } from "./evalCore.mjs";

export function createMeter(cap) {
  const budget = createBudget(cap);
  let pending = 0;
  let unconfirmed = 0;
  return {
    get spent() { return budget.spent; },
    get unconfirmed() { return unconfirmed + pending; },
    reserve(max) {
      budget.assertRoom(pending + unconfirmed + max);
      pending += max;
      let settled = false;
      return (actual) => {
        if (settled) throw new Error("request already settled");
        settled = true;
        pending -= max;
        if (actual === null) unconfirmed += max;
        else budget.add(actual);
      };
    },
  };
}

const ANTHROPIC = "/anthropic/v1/messages";
export const meteredModel = "anthropic/claude-sonnet-5-5";

function cents(usage) {
  const { input_tokens: input, output_tokens: output } = usage ?? {};
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  const write = usage.cache_creation_input_tokens ?? 0;
  const hour = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return (input * 2 + (write - hour) * 2.5 + hour * 4 + (usage.cache_read_input_tokens ?? 0) * 0.10 + output * 10) / 1e6;
}

export async function startProviderMeter({ cap, anthropicKey, fetchProvider = fetch }) {
  if (!anthropicKey) throw new Error("the provider meter requires the direct Anthropic API key");
  const meter = createMeter(cap);
  const sendError = (res, status, message) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "api_error", message } }));
  };
  const server = createServer(async (req, res) => {
    let settle;
    try {
      const path = req.url.split("?")[0];
      if (req.method !== "POST" || path !== ANTHROPIC) return sendError(res, 404, "eval meter: unsupported endpoint");
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) return sendError(res, 413, "eval meter: request too large");
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const customTools = (body.tools ?? []).every((t) => t.input_schema && (!t.type || t.type === "custom"));
      if (body.model !== meteredModel.split("/")[1] || !customTools || body.speed || body.inference_geo === "us") {
        return sendError(res, 400, "eval meter: only the pinned standard-price models and local tools are supported");
      }
      // Full published contexts at the highest supported input rate; reserve all requested output (including reasoning).
      const maxOut = body.max_tokens;
      const output = Number.isSafeInteger(maxOut) && maxOut > 0 ? Math.min(maxOut, 128000) : 128000;
      settle = meter.reserve(4 + output * 10 / 1e6);
      const url = `https://api.anthropic.com${path.slice(path.indexOf("/v1"))}`;
      const upstream = await fetchProvider(url, { method: "POST", headers: { "x-api-key": anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(180_000) });
      const type = upstream.headers.get("content-type") ?? "application/json";
      res.writeHead(upstream.status, { "content-type": type });
      let actual = null;
      if (type.includes("text/event-stream")) {
        let pending = "";
        let usage = {};
        const decoder = new TextDecoder();
        for await (const chunk of upstream.body) {
          if (!res.destroyed) res.write(chunk);
          const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
          pending = lines.pop();
          for (const line of lines) {
            if (!line.startsWith("data: ") || line.trim() === "data: [DONE]") continue;
            const event = JSON.parse(line.slice(6));
            if (event.type === "message_start") usage = event.message.usage ?? {};
            if (event.type === "message_delta") usage = { ...usage, ...event.usage };
            if (event.type === "message_stop") actual = cents(usage);
          }
        }
        settle(actual);
        res.end();
      } else {
        const text = await upstream.text();
        // A provider refusal did not run inference; gateway/ambiguous failures keep their reservation.
        actual = upstream.ok ? cents(JSON.parse(text).usage) : upstream.status < 500 ? 0 : null;
        settle(actual);
        res.end(text);
      }
    } catch (e) {
      settle?.(null);
      if (res.headersSent) res.destroy();
      else sendError(res, e instanceof BudgetExceeded ? 402 : 502, e instanceof BudgetExceeded ? e.message : "eval meter: upstream request interrupted or unmeterable");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { meter, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
