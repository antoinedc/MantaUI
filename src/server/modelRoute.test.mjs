import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveRoute } from "./modelRoute.mjs";

const PKG = "@opencode/ai/providers/";
const record = (providerID, pkg, over = {}) => ({ id: "m1", modelID: "up-1", providerID, name: "M1", package: PKG + pkg, settings: { baseURL: `https://${providerID}.example.com/v1/`, apiKey: `config-key-${providerID}` }, ...over });
const deps = (records, over = {}) => ({ models: async () => records, apiKey: async () => "", oauthToken: async () => "", lookup: async () => [{ address: "93.184.216.34", family: 4 }], ...over });
const of = (providerID, records, over) => resolveRoute({ providerID, modelID: "m1" }, deps(records, over));

test("the key and every configured header go to the headers, never to the config", async () => {
  const route = await of("acme", [record("acme", "openai-compatible", { headers: { "X-Tenant": "tenant-secret-1", Authorization: "Custom old" } })]);
  assert.deepEqual([route.domain, route.path], ["acme.example.com", "/v1/chat/completions"]);
  assert.deepEqual(route.headers, { "x-tenant": "tenant-secret-1", authorization: "Bearer config-key-acme" });
  assert.doesNotMatch(JSON.stringify(route.config), /config-key|tenant-secret|Custom old/);
});

test("a catalogue header whose value is part of the package's own name doesn't keep the task on the box", async () => {
  const route = await of("acme", [record("acme", "openrouter", { headers: { "X-Title": "opencode" } })]);
  assert.equal(route.headers["x-title"], "opencode");
});

test("a header's value copied into the model's definition keeps the task on the box", async () => {
  await assert.rejects(of("acme", [record("acme", "openai-compatible", { headers: { "X-Tenant": "tenant-secret-1" }, body: { user: "tenant-secret-1" } })]), /header's value/);
});

test("two providers side by side never mix, and the account's key wins over the config's", async () => {
  const records = [record("acme", "openai-compatible"), record("other", "anthropic")];
  const apiKey = async (id) => (id === "other" ? "account-key-other" : "");
  const [a, b] = [await of("acme", records, { apiKey }), await of("other", records, { apiKey })];
  assert.deepEqual(a.headers, { authorization: "Bearer config-key-acme" });
  assert.deepEqual([b.domain, b.path, b.headers], ["other.example.com", "/v1/messages", { "x-api-key": "account-key-other" }]);
});

test("a package that would open a WebSocket is told to use plain HTTP", async () => {
  const route = await of("acme", [record("acme", "openai/responses")]);
  assert.equal(route.config.providers.acme.settings.transport, "http");
});

test("what can't be reached from a machine, or has no readable key, gives one reason", async () => {
  const at = (baseURL) => [record("acme", "openai-compatible", { settings: { baseURL, apiKey: "config-key-acme" } })];
  for (const url of ["http://api.example.com/v1", "https://127.0.0.1/v1", "https://localhost/v1", "https://u:p@api.example.com/v1", "https://api.example.com/v1?k=1", "https://api.example.com/config-key-acme", "https://api.example.com:8443/v1", ""]) {
    await assert.rejects(of("acme", at(url)), /its provider/, url);
  }
  await assert.rejects(of("acme", at("https://api.example.com/v1"), { lookup: async () => [{ address: "10.0.0.5", family: 4 }] }), /not a public one/);
  await assert.rejects(of("acme", [record("acme", "amazon-bedrock")]), /package/);
  await assert.rejects(of("acme", [record("acme", "openai-compatible")], { oauthToken: async () => "tok" }), /signed in with an account/);
  await assert.rejects(of("acme", [record("acme", "openai-compatible", { settings: {} })]), /no API key/);
  await assert.rejects(of("acme", []), (e) => e.stays && /no model/.test(e.message));
});
