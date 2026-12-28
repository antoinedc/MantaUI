// The Claude add-on on a user's server, after ONE refused login. Real add-on code, planted login, nothing leaves this process.
//   node docs/reviews/evidence/own-servers-2026-12-25-tasks/review/login-after-401.mjs
import { createExchange } from "../../../../opencode-plugins-v2/manta-claude-max/lib/exchange.ts";
const PLACEHOLDER = "manta-placeholder-planted";
const ex = createExchange({
  resolver: { seatFor: async () => ({ ok: true, result: { seatId: null, live: true } }), refresh: async () => null, limit: async () => null, forget() {}, remember() {} }, // loopback.mjs NO_SEAT
  credentials: { readSeat: () => null, readLive: () => ({ accessToken: PLACEHOLDER, expiresAt: 4102444800000 }), invalidate() {}, hasSeats: () => false },
  parentOf: async () => null,
  send: async () => new Response("{}", { status: 401 }),
  env: { MANTA_CLAUDE_LOGIN_PROXY: "http://127.0.0.1:8790", ANTHROPIC_CLI_VERSION: "2.1.300" },
});
const call = async (n) => {
  const event = { sessionID: "s", request: new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"claude-haiku-4-5","messages":[]}' }) };
  await ex.onRequest(event);
  console.log(n, "->", new URL(event.request.url).origin, "| login header:", event.request.headers.get("authorization") ? "placeholder" : "none");
  return event;
};
const first = await call("call 1");
const together = await call("call 2 (started before call 1 was refused)");
await ex.onResponse({ request: first.request, response: new Response("{}", { status: 401 }) });
await call("call 3 (after the 401)");
await call("call 4 (the box has renewed the login since; the placeholder is the same)");
