import { test } from "node:test";
import assert from "node:assert/strict";
import { zstdCompressSync } from "node:zlib";
import { checkOpenaiRequest, checkOpenaiMessages, checkOpenaiResponse, decodeOpenaiBody, codexMethod, OPENAI_MODEL } from "../agents/proactive-openai.mjs";

test("subscription setup selects Codex OAuth, never the first token-sharing or API method", () => {
  const methods = [{ type: "oauth", id: "chatgpt-token-sharing" }, { type: "api", id: "api" }, { type: "oauth", id: "chatgpt-browser" }];
  assert.equal(codexMethod(methods)?.id, "chatgpt-browser");
  assert.equal(codexMethod(methods.slice(0, 2)), undefined);
});

test("only the exact approved model at direct OpenAI endpoints is admitted", () => {
  for (const url of ["https://chatgpt.com/backend-api/codex/responses"]) {
    assert.doesNotThrow(() => checkOpenaiRequest("openai", url, "gpt-6.1-sol"));
  }
  for (const [provider, url, model] of [
    ["astra", "https://api.openai.com/v1/responses", "gpt-6.1-sol"],
    ["anthropic", "https://api.anthropic.com/v1/messages", "claude-opus-5-5"],
    ["openai", "https://proxy.example/v1/responses", "gpt-6.1-sol"],
    ["openai", "https://api.openai.com.evil.example/v1/responses", "gpt-6.1-sol"],
    ["openai", "http://api.openai.com/v1/responses", "gpt-6.1-sol"],
    ["openai", "https://api.openai.com/v1/responses", "gpt-6-sol"],
  ]) assert.throws(() => checkOpenaiRequest(provider, url, model), /Refused non-approved OpenAI replay request/);
});

test("subscription replay refuses platform API requests even with the approved model", () => {
  assert.throws(() => checkOpenaiRequest("openai", "https://api.openai.com/v1/responses", "gpt-6.1-sol"), /Refused non-approved/);
});

test("all assistant messages must confirm the approved provider/model, not just the requested pin", () => {
  const assistant = { type: "assistant", model: { providerID: "openai", id: "gpt-6.1-sol" } };
  assert.equal(OPENAI_MODEL, "openai/gpt-6.1-sol");
  assert.doesNotThrow(() => checkOpenaiMessages([assistant]));
  for (const messages of [[], [assistant, { ...assistant, model: { providerID: "astra", id: "gpt-6.1-sol" } }], [{ ...assistant, model: { providerID: "openai", id: "gpt-6-sol" } }]]) {
    assert.throws(() => checkOpenaiMessages(messages), /OpenAI replay model verification failed/);
  }
});

test("server Responses events must independently confirm the exact model", () => {
  assert.equal(checkOpenaiResponse('event: response.created\ndata: {"response":{"model":"gpt-6.1-sol"}}\n\ndata: [DONE]\n'), "gpt-6.1-sol");
  for (const text of ['{"model":"gpt-6-sol"}', 'data: {"response":{"model":"astra/gpt-6.1-sol"}}\n', 'data: {"type":"response.completed"}\n']) {
    assert.throws(() => checkOpenaiResponse(text), /server response model verification failed/);
  }
});

test("the request guard inspects zstd-compressed OpenAI JSON without rewriting the request", () => {
  const raw = Buffer.from('{"model":"gpt-6.1-sol","input":[]}');
  const compressed = zstdCompressSync(raw);
  assert.deepEqual(decodeOpenaiBody(compressed, "zstd"), { model: "gpt-6.1-sol", input: [] });
  assert.deepEqual(decodeOpenaiBody(raw, null), { model: "gpt-6.1-sol", input: [] });
  assert.throws(() => decodeOpenaiBody(raw, "unexpected"), /Unsupported OpenAI replay content encoding/);
});
