// Codex (ChatGPT subscription) seat rewrite — the `openai` half of V1
// `manta-accounts`. The identity changes: authorization, ChatGPT-Account-Id and the
// compute-residency header. The URL is never touched. The body is touched ONLY by
// `rewriteResponsesBody` below (system prompt → leading developer message), and only
// for the models of an allow-list that is EMPTY unless switched on (Brief R2).

const RESIDENCY_HEADER = "x-openai-internal-codex-residency";
const AUTH_CLAIM = "https://api.openai.com/auth";

/** Claims of a JWT (no signature check — we only read our own seat's token). */
export function jwtClaims(token: string): any {
  try {
    const part = String(token).split(".")[1];
    if (!part) return null;
    return JSON.parse(Buffer.from(part, "base64url").toString("utf-8"));
  } catch {
    return null;
  }
}

/** The Codex residency value for a token, or null (header removed). */
export function residencyFromToken(token: string): string | null {
  const claims = jwtClaims(token);
  const v = claims?.[AUTH_CLAIM]?.chatgpt_compute_residency ?? claims?.chatgpt_compute_residency;
  return typeof v === "string" && v && v !== "no_constraint" ? v : null;
}

/** A copy of `headers` carrying the seat's Codex identity. Nothing else changes. */
export function codexHeaders(headers: Headers, seat: { accessToken: string; accountId?: string }): Headers {
  const out = new Headers(headers);
  out.set("authorization", `Bearer ${seat.accessToken}`);
  if (seat.accountId) out.set("ChatGPT-Account-Id", seat.accountId);
  else out.delete("ChatGPT-Account-Id");
  const residency = residencyFromToken(seat.accessToken);
  if (residency) out.set(RESIDENCY_HEADER, residency);
  else out.delete(RESIDENCY_HEADER);
  return out;
}

// ---- R2: the system prompt as the first developer message ---------------------
//
// OpenAI's prompt-caching guide: "In the Responses API, models starting with GPT-6.2
// append top-level instructions after input and bill those tokens at the uncached
// input rate, even on a cache hit. Put reusable instructions in the first developer
// message in input." OpenCode 2.0.30 puts the WHOLE system prompt in top-level
// `instructions` (recorded: scripts/opencode-v2/fixtures/gpt62-bodies.json), so on those
// models every request pays full price for it. Moving the text, verbatim, into a leading
// `developer` message of `input` makes it part of the cached prefix. Nothing else changes.

/** Environment variable that overrides the allow-list (comma-separated rules, e.g. `gpt-6.2`). */
export const SYSTEM_AS_DEVELOPER_ENV = "MANTA_OPENAI_SYSTEM_AS_DEVELOPER";

/**
 * Models whose requests are rewritten when the env override is absent. ON by default since the live probe of
 * 2026-12-12 (scripts/opencode-v2/live-codex-instructions.probe.mjs, box ChatGPT login, gpt-6.2-sol): the Codex
 * endpoint accepts the short `instructions` stub next to the developer message (HTTP 200) and caches the
 * developer-message prefix. Each rule is a MINIMUM version: `gpt-6.2` means gpt-6.2 and every later gpt-N.M.
 * Turn it off with `MANTA_OPENAI_SYSTEM_AS_DEVELOPER=off` (or an empty value) in opencode's environment.
 */
export const DEFAULT_SYSTEM_AS_DEVELOPER: readonly string[] = ["gpt-6.2"];

/**
 * The same default for the OpenAI API-key path (api.openai.com/v1/responses): EMPTY, so with no env set those requests are not even
 * read. That endpoint was never probed live (it drops `instructions` entirely, and the one-shot sessions would pay a 1.25x cache write
 * on the system text), so it stays off until a funded key shows two requests in one session with the developer message and no
 * `instructions` returning 200, the second with `cached_tokens > 0`, and the one-shot cost is decided (docs/repo-notes/release-box-runtime.md).
 * An explicit `MANTA_OPENAI_SYSTEM_AS_DEVELOPER` still applies to both paths.
 */
export const DEFAULT_SYSTEM_AS_DEVELOPER_API: readonly string[] = [];

/** What stays in `instructions` for the Codex endpoint, which expects the field. Proven live 2026-12-12: see above. */
export const CODEX_INSTRUCTIONS_STUB = "Follow the developer message.";

const MODEL_VERSION = /^gpt-(\d+)(?:\.(\d+))?(?=$|-)/;

/** `[major, minor]` of a `gpt-N[.M][-…]` model id, or null (anything else is unknown). */
export function gptVersion(model: string): [number, number] | null {
  const m = MODEL_VERSION.exec(String(model ?? ""));
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null;
}

/** The active rules: the env override (`off` / empty = none) or `defaults` (the Codex default unless a path passes its own). */
export function systemAsDeveloperRules(
  env: Record<string, string | undefined>,
  defaults: readonly string[] = DEFAULT_SYSTEM_AS_DEVELOPER,
): string[] {
  const raw = env[SYSTEM_AS_DEVELOPER_ENV];
  if (raw === undefined) return [...defaults];
  return raw
    .split(",")
    .map((r) => r.trim().toLowerCase().replace(/[*+]+$/, "")) // `gpt-6.2*` / `gpt-6.2+` read as `gpt-6.2`
    .filter((r) => r && r !== "off");
}

/** Is `model` at or above the version of one of the rules? An unknown id or an unparseable rule never matches. */
export function systemAsDeveloperApplies(model: string, rules: readonly string[]): boolean {
  const v = gptVersion(model);
  if (!v) return false;
  return rules.some((rule) => {
    const min = gptVersion(rule);
    return !!min && (v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]));
  });
}

export interface ResponsesRewrite {
  /** The body to send (the input text itself when nothing changed). */
  body: string;
  changed: boolean;
}

/**
 * Moves top-level `instructions` into a leading developer message of `input`.
 *   - `leave`: what stays in `instructions` — a string (Codex needs the field) or null (the field is removed).
 *   - Untouched (changed:false): not JSON / no array `input` / no non-empty `instructions` / `instructions`
 *     already is `leave` (so a body is rewritten once, never twice).
 *   - A body that already starts with a developer message keeps it, after ours.
 * Key order, tools and every other field are kept as they were.
 */
export function rewriteResponsesBody(text: string, leave: string | null): ResponsesRewrite {
  const same = { body: text, changed: false };
  let obj: any;
  try {
    obj = JSON.parse(text);
  } catch {
    return same;
  }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.input)) return same;
  const instructions = obj.instructions;
  if (typeof instructions !== "string" || !instructions.trim() || instructions === leave) return same;
  obj.input = [{ type: "message", role: "developer", content: [{ type: "input_text", text: instructions }] }, ...obj.input];
  if (leave === null) delete obj.instructions;
  else obj.instructions = leave;
  return { body: JSON.stringify(obj), changed: true };
}

type Zstd = { zstdCompressSync?: (b: Uint8Array) => Uint8Array; zstdDecompressSync?: (b: Uint8Array) => Uint8Array };

/** The body text of a Codex request: identity, or zstd (what OpenCode 2.0.30 sends there). null = can't read it. */
export async function decodeBody(bytes: Uint8Array, encoding: string | null): Promise<string | null> {
  try {
    const enc = (encoding ?? "").trim().toLowerCase();
    if (enc === "" || enc === "identity") return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (enc !== "zstd") return null;
    const z: Zstd = (await import("node:zlib")) as any;
    return z.zstdDecompressSync ? new TextDecoder("utf-8", { fatal: true }).decode(z.zstdDecompressSync(bytes)) : null;
  } catch {
    return null;
  }
}

/** The inverse of `decodeBody`; null when the encoding can't be produced (the caller then leaves the request alone). */
export async function encodeBody(text: string, encoding: string | null): Promise<Uint8Array | null> {
  try {
    const enc = (encoding ?? "").trim().toLowerCase();
    const bytes = new TextEncoder().encode(text);
    if (enc === "" || enc === "identity") return bytes;
    if (enc !== "zstd") return null;
    const z: Zstd = (await import("node:zlib")) as any;
    return z.zstdCompressSync ? new Uint8Array(z.zstdCompressSync(bytes)) : null;
  } catch {
    return null;
  }
}
