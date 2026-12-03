import { test } from "node:test";
import assert from "node:assert/strict";
import { zstdCompressSync } from "node:zlib";
import { openaiCredential, checkOpenaiRequest, checkOpenaiMessages, checkOpenaiResponse, decodeOpenaiBody, OPENAI_MODEL } from "../agents/proactive-openai.mjs";

test("the sandbox credential excludes refresh tokens and unrelated provider credentials", () => {
  const got = openaiCredential({ openai: { type: "oauth", access: "test-access", refresh: "real-refresh-never-copy", accountId: "test-account", expires: 3_600_000 }, astra: { key: "never-copy" } }, 0);
  assert.deepEqual(got, { type: "oauth", access: "test-access", refresh: "disabled-test-refresh", expires: 3_600_000, metadata: { accountID: "test-account" } });
});

test("expired, too-short, or non-OAuth credentials refuse before a model call", () => {
  for (const entry of [{}, { type: "api", key: "x" }, { type: "oauth", access: "x", expires: 1 }, { type: "oauth", access: "x", expires: 1_199_999 }]) {
    assert.throws(() => openaiCredential({ openai: entry }, 0), /OpenAI replay requires/);
  }
});

test("only the exact approved model at direct OpenAI endpoints is admitted", () => {
  for (const url of ["https://chatgpt.com/backend-api/codex/responses", "https://api.openai.com/v1/responses"]) {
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
