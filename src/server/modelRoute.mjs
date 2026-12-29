// The route from a task's machine to its model: `{ domain, path, headers, config }`. `headers` holds every secret (the key and every
// configured header) and goes only to whatever adds them outside the machine. `config` is the engine's config file there: no secret.
// Built from what OpenCode really uses (`GET /api/model` and its stored credential), so a provider needs no block in the user's config.
// Paths, headers and the precedence below were observed on OpenCode 2.6.7.
import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { decodeJwtClaims } from "./codexRefresh.mjs";

export const PLACEHOLDER = "placeholder-replaced-at-the-edge";
/** `stays`: the message is the one reason the task runs on the box; it names no secret, so it may be logged. */
const stays = (why) => Object.assign(new Error(why), { stays: true });
const PROVIDERS = "@opencode/ai/providers/";
/** A ChatGPT plan's one address (#440): plain requests only, compressed, as measured on a Freestyle machine. */
const CHATGPT = { domain: "chatgpt.com", base: "/backend-api/codex" };
const chat = { path: () => "/chat/completions", header: "authorization" };
const responses = { path: () => "/responses", header: "authorization" };
const messages = { path: () => "/messages", header: "x-api-key" };
/** `http`: the package would otherwise open a WebSocket, which no header rule matches. */
const PACKAGES = {
  "openai-compatible": chat,
  "openai-compatible/responses": responses,
  openai: { ...responses, http: true },
  "openai/responses": { ...responses, http: true },
  "openai/chat": { ...chat, http: true },
  anthropic: messages,
  "anthropic-compatible": messages,
  google: { path: (id) => `/models/${id}:streamGenerateContent`, header: "x-goog-api-key" },
  "google/interactions": { path: () => "/interactions", header: "x-goog-api-key" },
  openrouter: chat,
  groq: chat,
  mistral: chat,
  deepseek: chat,
  "zai/chat": chat,
  "moonshot/chat": chat,
  xai: { ...responses, http: true },
};

const notPublic = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]]) notPublic.addSubnet(net, bits);
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10]]) notPublic.addSubnet(net, bits, "ipv6");

async function publicUrl(baseURL, key, lookup) {
  let url;
  try {
    url = new URL(baseURL);
  } catch {
    throw stays("its provider has no usable base URL");
  }
  if (url.protocol !== "https:") throw stays("its provider's base URL is not https");
  if (url.port) throw stays("its provider's base URL names a port");
  if (url.username || url.password || url.search || url.hash || baseURL.includes(key)) throw stays("its provider's base URL holds a key, a login or a query");
  const host = url.hostname;
  const local = isIP(host.replace(/^\[|\]$/g, "")) || !host.includes(".") || /\.(local|localhost|internal|ts\.net)\.?$/.test(host);
  const addresses = local ? [] : await lookup(host, { all: true }).catch(() => []);
  if (!addresses.length || addresses.some((a) => notPublic.check(a.address, a.family === 6 ? "ipv6" : "ipv4"))) throw stays("its provider's address is not a public one");
  return url;
}

const SECRET_NAME = /key|token|secret|auth|password|credential|header/i;
// (`transport` is the route's: a model's own would win over the provider's and open a WebSocket)
const plainSettings = (settings) => Object.fromEntries(Object.entries(settings ?? {}).filter(([k]) => !SECRET_NAME.test(k) && k !== "baseURL" && k !== "transport"));
const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(typeof v === "object" && v && !Object.keys(v).length)));

/** The model as the machine's config defines it: an allowlist, without any `headers`. */
function definitionOf(m) {
  return some({
    modelID: m.modelID,
    name: m.name,
    package: m.package,
    capabilities: m.capabilities,
    limit: m.limit,
    compatibility: m.compatibility,
    settings: plainSettings(m.settings),
    body: m.body,
    variants: m.variants?.map((v) => some({ id: v.id, settings: plainSettings(v.settings), body: v.body })),
  });
}

/** The value of the residency header a token names, or null (as the add-on's `codex.ts`). */
function residencyOf(token) {
  const claims = decodeJwtClaims(token);
  const v = claims?.["https://api.openai.com/auth"]?.chatgpt_compute_residency ?? claims?.chatgpt_compute_residency;
  return typeof v === "string" && v && v !== "no_constraint" ? v : null;
}

/** The box alone renews the login: the machine gets the access token and the account, at the edge. */
function chatgptRoute(found, modelID, login) {
  const { access, accountId } = login ?? {};
  if (!access || !accountId) throw stays("its ChatGPT login can't be read");
  const residency = residencyOf(access);
  const headers = { authorization: `Bearer ${access}`, "chatgpt-account-id": accountId, ...(residency ? { "x-openai-internal-codex-residency": residency } : {}) };
  if (Object.values(headers).some((v) => !/^[\x20-\x7e]+$/.test(v))) throw stays("its ChatGPT login can't be sent");
  const definition = definitionOf(found);
  if (JSON.stringify({ ...definition, package: undefined }).includes(access)) throw stays("its model's definition holds the key");
  const settings = { baseURL: `https://${CHATGPT.domain}${CHATGPT.base}`, apiKey: PLACEHOLDER, transport: "http", encoding: "zstd" };
  const config = { providers: { openai: { package: found.package, settings, models: { [modelID]: definition } } } };
  return { domain: CHATGPT.domain, path: `${CHATGPT.base}/responses`, headers, config };
}

/**
 * `model`: { providerID, modelID, variant? } of the task. `models()` → `GET /api/model`'s data; `apiKey(providerID)` → the active
 * stored key or ""; `oauthToken(providerID)` → the active account's token or ""; `chatgpt()` → the ChatGPT login that serves the task,
 * { access, accountId }, or null. Throws the one reason its task stays on the box.
 */
export async function resolveRoute(model, { models, apiKey, oauthToken, chatgpt, lookup = dnsLookup }) {
  const { providerID, modelID, variant } = model;
  const found = (await models()).find((m) => m.providerID === providerID && m.id === modelID);
  if (!found) throw stays(`OpenCode has no model ${providerID}/${modelID}`);
  const name = String(found.package ?? "").replace(PROVIDERS, "");
  const kind = String(found.package ?? "").startsWith(PROVIDERS) && Object.hasOwn(PACKAGES, name) ? PACKAGES[name] : null;
  if (!kind) throw stays(`its provider's package (${found.package}) can't be given to a machine`);
  if (providerID === "openai" && (await oauthToken(providerID))) return chatgptRoute(found, modelID, await chatgpt?.());
  if (await oauthToken(providerID)) throw stays("its provider is signed in with an account, not an API key");
  // (the account's key wins over the config's)
  const key = (await apiKey(providerID)) || found.settings?.apiKey;
  if (!key) throw stays("no API key of its provider can be read");
  const url = await publicUrl(String(found.settings?.baseURL ?? ""), key, lookup);
  const base = url.pathname.replace(/\/+$/, "");

  const configured = { ...found.headers, ...found.variants?.find((v) => v.id === variant)?.headers };
  const headers = Object.fromEntries(Object.entries(configured).map(([k, v]) => [k.toLowerCase(), String(v)]));
  // (the key wins over a configured header of the same name)
  headers[kind.header] = kind.header === "authorization" ? `Bearer ${key}` : key;
  if (Object.values(headers).some((v) => !/^[\x20-\x7e]+$/.test(v))) throw stays("its provider has a header or key that can't be sent");

  const definition = definitionOf(found);
  const settings = some({ baseURL: `${url.origin}${base}`, apiKey: PLACEHOLDER, transport: kind.http ? "http" : undefined });
  const config = { providers: { [providerID]: { package: found.package, settings, models: { [modelID]: definition } } } };
  // a secret copied into a setting or a body (short header values such as a client's name are in ordinary text too)
  // (the package is one of the table's, and its name is ordinary text: "@opencode/…")
  const text = JSON.stringify({ ...definition, package: undefined });
  if (text.includes(key) && key.length >= 8) throw stays("its model's definition holds the key");
  if (Object.values(configured).some((v) => String(v).length >= 8 && text.includes(String(v)))) throw stays("its model's definition holds a header's value");

  return { domain: url.hostname, path: `${base}${kind.path(found.modelID ?? modelID)}`, headers, config };
}
