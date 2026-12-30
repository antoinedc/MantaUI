import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveRoute } from "./modelRoute.mjs";

const PKG = "@opencode/ai/providers/";
const record = (providerID, pkg, over = {}) => ({ id: "m1", modelID: "up-1", providerID, name: "M1", package: PKG + pkg, settings: { baseURL: `https://${providerID}.example.com/v1/`, apiKey: `config-key-${providerID}` }, ...over });
const deps = (records, over = {}) => ({ models: async () => records, outsideModels: async () => records, apiKey: async () => "", oauthToken: async () => "", lookup: async () => [{ address: "93.184.216.34", family: 4 }], ...over });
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

const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const gpt = [record("openai", "openai/responses", { settings: { baseURL: "https://chatgpt.com/backend-api/codex" }, variants: [{ id: "high", settings: { transport: "websocket", reasoningEffort: "high" } }] })];
const plan = (login) => of("openai", gpt, { oauthToken: async () => login?.access ?? "tok", chatgpt: async () => login });

test("a ChatGPT plan goes to chatgpt.com with its token and account, over compressed plain requests", async () => {
  const access = jwt({});
  const route = await plan({ access, accountId: "acct-marker" });
  assert.deepEqual([route.domain, route.path, route.headers], ["chatgpt.com", "/backend-api/codex/responses", { authorization: `Bearer ${access}`, "chatgpt-account-id": "acct-marker" }]);
  const { settings, models } = route.config.providers.openai;
  assert.deepEqual([settings.transport, settings.encoding, settings.baseURL], ["http", "zstd", "https://chatgpt.com/backend-api/codex"]);
  assert.deepEqual(models.m1.variants, [{ id: "high", settings: { reasoningEffort: "high" } }], "a model's own transport must not win");
  assert.doesNotMatch(JSON.stringify(route.config), /acct-marker|h\.e30\.s/);
});

test("the residency header goes along only when the token names one", async () => {
  const access = jwt({ "https://api.openai.com/auth": { chatgpt_compute_residency: "eu" } });
  assert.equal((await plan({ access, accountId: "a" })).headers["x-openai-internal-codex-residency"], "eu");
  const none = await plan({ access: jwt({ chatgpt_compute_residency: "no_constraint" }), accountId: "a" });
  assert.equal("x-openai-internal-codex-residency" in none.headers, false);
});

test("a ChatGPT login that can't be read keeps the task on the box, and another provider's sign-in still does", async () => {
  await assert.rejects(plan(null), (e) => e.stays && /ChatGPT login can't be read/.test(e.message));
  await assert.rejects(of("acme", [record("acme", "openai-compatible")], { oauthToken: async () => "tok" }), /signed in with an account/);
});

const acme = (over) => of("acme", [record("acme", "openai-compatible", over)]);

test("a secret nested in a setting never reaches the config, and harmless token and key settings stay", async () => {
  const settings = { baseURL: "https://api.example.com/v1", apiKey: "config-key-acme", extra: { deeper: [{ clientSecret: "nested-marker-1", access_token: "nested-marker-2", apikey: "nested-marker-3" }] }, maxTokens: 8000, thinking: { budgetTokens: 1000 }, promptCacheKey: "cache-1" };
  const variants = [{ id: "high", settings: { auth: { token: "nested-marker-4" }, max_output_tokens: 5 } }];
  const { config } = await acme({ settings, variants });
  assert.doesNotMatch(JSON.stringify(config), /nested-marker/);
  const m1 = config.providers.acme.models.m1;
  assert.deepEqual([m1.settings.maxTokens, m1.settings.thinking, m1.settings.promptCacheKey, m1.variants[0].settings.max_output_tokens], [8000, { budgetTokens: 1000 }, "cache-1", 5]);
});

test("a body that names a secret, at any depth, keeps the task on the box", async () => {
  for (const over of [{ body: { metadata: { api_key: "v" } } }, { body: { a: [{ Authorization: "v" }] } }, { variants: [{ id: "high", body: { x: { password: "v" } } }] }]) {
    await assert.rejects(acme(over), (e) => e.stays && /body holds a secret/.test(e.message), JSON.stringify(over));
  }
  await acme({ body: { max_tokens: 5, thinking: { budget_tokens: 2 }, prompt_cache_key: "c" } });
});

test("addresses that carry or are a private one are not public", async () => {
  for (const [address, family] of [["64:ff9b::a00:1", 6], ["2002:a00:1::1", 6], ["198.18.0.1", 4], ["224.0.0.1", 4], ["255.255.255.255", 4]]) {
    await assert.rejects(of("acme", [record("acme", "openai-compatible")], { lookup: async () => [{ address, family }] }), /not a public one/, address);
  }
});

test("a gateway that takes its destination from a header stays on the box", async () => {
  const at = (host, headers) => acme({ settings: { baseURL: `https://${host}/v1`, apiKey: "config-key-acme" }, headers });
  for (const [host, headers] of [
    ["gateway.helicone.ai", {}],
    ["api.portkey.ai", {}],
    ["llm.example.com", { "Helicone-Auth": "v" }],
    ["llm.example.com", { "x-portkey-provider": "openai" }],
    ["llm.example.com", { "X-Upstream-Host": "api.other.example" }],
    ["llm.example.com", { "x-route": "https://api.other.example/v1" }],
  ]) {
    await assert.rejects(at(host, headers), (e) => e.stays && /destination from a header/.test(e.message), `${host} ${JSON.stringify(headers)}`);
  }
  await at("openrouter.ai", { "HTTP-Referer": "https://opencode.ai/", "X-Title": "opencode" });
});

const other = record("other", "openai-compatible");
const inProject = (mine, outside, over) => of("acme", [mine], { outsideModels: async () => [outside, other], ...over });
const moved = (more) => record("acme", "openai-compatible", { settings: { baseURL: "https://elsewhere.example.org/v1", apiKey: "config-key-acme", ...more } });

test("a project can't send a key from outside it to another address", async () => {
  const stays = (e) => e.stays && /project's config changes its provider's address/.test(e.message);
  const plain = record("acme", "openai-compatible");
  await assert.rejects(inProject(moved(), plain), stays, "the global config's key");
  await assert.rejects(inProject(moved({ apiKey: "own" }), plain, { apiKey: async () => "stored-account-key" }), stays, "the account's key");
  await assert.rejects(inProject(moved({ apiKey: "config-key-other" }), plain), stays, "another provider's key");
  await assert.rejects(inProject({ ...moved({ apiKey: "own" }), headers: { "x-auth": "global-header-value" } }, { ...plain, headers: { "x-auth": "global-header-value" } }), stays, "a global header");
  // a provider only the project defines, on a stored key
  await assert.rejects(of("acme", [moved()], { outsideModels: async () => [other], apiKey: async () => "stored-account-key" }), stays);
});

test("a project's own address goes with a key of its own, and passes the same checks", async () => {
  const route = await inProject(moved({ apiKey: "project-own-key" }), record("acme", "openai-compatible"));
  assert.deepEqual([route.domain, route.headers.authorization], ["elsewhere.example.org", "Bearer project-own-key"]);
  await assert.rejects(inProject(moved({ apiKey: "project-own-key", baseURL: "http://elsewhere.example.org/v1" }), record("acme", "openai-compatible")), /not https/);
});

test("the box's model list not being ready keeps the task on the box", async () => {
  await assert.rejects(of("acme", [record("acme", "openai-compatible")], { outsideModels: async () => [] }), (e) => e.stays && /not ready/.test(e.message));
});

test("Helicone's older domain is a gateway too", async () => {
  await assert.rejects(of("acme", [record("acme", "openai-compatible", { settings: { baseURL: "https://oai.hconeai.com/v1", apiKey: "config-key-acme" } })]), /destination from a header/);
});

test("OpenCode's built-in Kong and Bifrost, whose key goes in a header of their own, stay on the box", async () => {
  for (const [id, header] of [["kong", "apikey"], ["bifrost", "x-bf-vk"]]) {
    await assert.rejects(of(id, [record(id, "openai-compatible")]), (e) => e.stays && e.message.includes(`header of its own (${header})`));
  }
});
