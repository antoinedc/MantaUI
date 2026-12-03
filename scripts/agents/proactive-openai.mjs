// Evaluation-only policy. No provider, credential, or model fallback.
import { zstdDecompressSync } from "node:zlib";
export const OPENAI_MODEL = "openai/gpt-6.1-sol";
export const OPENAI_CASE_MS = 60_000;
export const OPENAI_TOTAL_MS = 15 * 60_000;
export const OPENAI_REQUESTS_PER_SESSION = 8;

export function decodeOpenaiBody(bytes, encoding) {
  if (encoding && encoding !== "identity" && encoding !== "zstd") throw new Error("Unsupported OpenAI replay content encoding");
  const raw = Buffer.from(bytes);
  return JSON.parse((encoding === "zstd" ? zstdDecompressSync(raw) : raw).toString("utf8"));
}

/** A disposable V2 credential; the real refresh token must never reach the sandbox. */
export function openaiCredential(parsed, now = Date.now()) {
  const entry = parsed?.openai ?? parsed;
  if (entry?.type !== "oauth" || typeof entry.access !== "string" || !entry.access || !Number.isFinite(entry.expires) || entry.expires - now < 20 * 60_000) {
    throw new Error("OpenAI replay requires an existing OAuth access token valid for at least 20 minutes");
  }
  return { type: "oauth", access: entry.access, refresh: "disabled-test-refresh", expires: entry.expires,
    ...(entry.accountId ? { metadata: { accountID: entry.accountId } } : {}) };
}

/** Gate the actual outgoing provider/model/destination, before credentials or prompts are sent. */
export function checkOpenaiRequest(provider, url, model) {
  const target = new URL(url);
  const direct = (target.origin === "https://chatgpt.com" && target.pathname === "/backend-api/codex/responses") ||
    (target.origin === "https://api.openai.com" && target.pathname === "/v1/responses");
  if (provider !== "openai" || model !== "gpt-6.1-sol" || !direct || target.username || target.password) {
    throw new Error("Refused non-approved OpenAI replay request (no Astra, Anthropic, proxy or model fallback)");
  }
}

export function checkOpenaiMessages(messages) {
  const replies = messages.filter((m) => m.type === "assistant");
  if (!replies.length || replies.some((m) => m.model?.providerID !== "openai" || m.model?.id !== "gpt-6.1-sol")) {
    throw new Error("OpenAI replay model verification failed; result is not a measurement");
  }
}

/** Server-reported Responses model, not just OpenCode's requested model metadata. */
export function checkOpenaiResponse(text) {
  const models = new Set();
  const lines = text.trim().startsWith("{") ? [text] : text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
  for (const line of lines) {
    if (line === "[DONE]") continue;
    const data = JSON.parse(line);
    const model = data.response?.model ?? data.model;
    if (model) models.add(model);
  }
  if (models.size !== 1 || !models.has("gpt-6.1-sol")) throw new Error("OpenAI server response model verification failed; no fallback");
  return "gpt-6.1-sol";
}
