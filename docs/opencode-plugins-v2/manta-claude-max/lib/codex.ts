// Codex (ChatGPT subscription) seat rewrite — the `openai` half of V1
// `manta-accounts`. The identity changes: authorization, ChatGPT-Account-Id and the
// compute-residency header. The URL is never touched, and neither is the body: OpenCode
// puts the system prompt in a leading developer message itself. `decodeBody` / `encodeBody`
// below only serve the refused-reasoning filter and the request fingerprint (exchange.ts).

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

type Zstd = { zstdCompressSync?: (b: Uint8Array) => Uint8Array; zstdDecompressSync?: (b: Uint8Array) => Uint8Array };

/** The body text of a Codex request: identity, or zstd (OpenCode 2.0.30 compressed it). null = can't read it. */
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
