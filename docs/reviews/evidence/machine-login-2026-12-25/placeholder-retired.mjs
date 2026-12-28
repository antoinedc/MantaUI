// What the Claude add-on sends from a Freestyle task machine after ONE call that Freestyle's edge did not put the login in.
// Run from the repo root: node docs/reviews/evidence/machine-login-2026-12-25/placeholder-retired.mjs   (no network, no login)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCredentialReader } from "../../../opencode-plugins-v2/manta-claude-max/lib/creds.ts";
import { createExchange } from "../../../opencode-plugins-v2/manta-claude-max/lib/exchange.ts";

const home = mkdtempSync(join(tmpdir(), "machine-login-"));
const liveFile = join(home, "credentials.json");
// the file scripts/worker/snapshot/provision.sh writes
writeFileSync(liveFile, '{"claudeAiOauth":{"accessToken":"placeholder-replaced-at-the-edge","refreshToken":"placeholder","expiresAt":4102444800000,"scopes":["user:inference"],"subscriptionType":"max"}}');
// what src/worker/loopback.mjs answers (NO_SEAT)
const noSeat = { seatId: null, live: true };
const resolver = { seatFor: async () => ({ ok: true, result: noSeat }), limit: async () => noSeat, refresh: async () => noSeat, forget() {}, remember() {} };
const ex = createExchange({ resolver, credentials: createCredentialReader({ rootDir: () => join(home, "none"), liveFile: () => liveFile }), parentOf: async () => null, send: async () => { throw new Error("nothing is resent"); }, sleep: async () => {}, env: { ANTHROPIC_CLI_VERSION: "2.1.300" } });
const call = async () => {
  const event = { sessionID: "s", request: new Request("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 1, messages: [{ role: "user", content: "x" }] }) }) };
  await ex.onRequest(event);
  return event;
};
const first = await call();
console.log("call 1 authorization:", first.request.headers.get("authorization"), "| subscription beta header:", first.request.headers.get("anthropic-beta"));
const answer = { request: first.request, response: new Response('{"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}', { status: 401 }) };
await ex.onResponse(answer);
console.log("call 1 ends with:", answer.response.status);
for (const n of [2, 3]) {
  const { request } = await call();
  console.log(`call ${n} authorization:`, request.headers.get("authorization"), "| subscription beta header:", request.headers.get("anthropic-beta"));
}
rmSync(home, { recursive: true, force: true });
