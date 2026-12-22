#!/usr/bin/env node
// asc.mjs — App Store Connect API signer + tiny client for release checks.
//
//   node scripts/release/asc.mjs                 # latest iOS builds (VALID = really in ASC)
//   node scripts/release/asc.mjs builds          # same
//   node scripts/release/asc.mjs api GET  /v1/certificates
//   node scripts/release/asc.mjs api DELETE /v1/certificates/<id>   # frees a cert slot
//
// Credentials come from the three Secrets-card entries (scope project:manta).
// Each is read from the env var itself, or from the file named by `<NAME>_FILE`
// (what `secret_provide` returns: a 0600 file path):
//   ASC_KEY_ID, ASC_ISSUER_ID, ASC_API_KEY_P8
// The Secrets card flattens the .p8's newlines into spaces; the PEM is rebuilt
// before signing.

import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const ASC_API = "https://api.appstoreconnect.apple.com";
export const ASC_APP_ID = "6792363427"; // MantaUI in App Store Connect
const TOKEN_TTL_SECONDS = 10 * 60; // Apple allows at most 20 minutes

// Rebuild a parseable PEM from a .p8 whose newlines were flattened to spaces
// (or lost entirely). Real PEMs pass through with the same body.
export function normalizePem(raw) {
  const m = /-----BEGIN ([A-Z ]*PRIVATE KEY)-----([\s\S]*?)-----END \1-----/.exec(String(raw));
  if (!m) throw new Error("ASC_API_KEY_P8 has no '-----BEGIN ... PRIVATE KEY-----' block");
  const body = m[2].replace(/\s+/g, "");
  if (!body) throw new Error("ASC_API_KEY_P8 private key block is empty");
  const lines = body.match(/.{1,64}/g).join("\n");
  return `-----BEGIN ${m[1]}-----\n${lines}\n-----END ${m[1]}-----\n`;
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");

// ES256 JWT for the ASC API. `now` is seconds since the epoch.
export function signJwt({ keyId, issuerId, p8 }, now = Math.floor(Date.now() / 1000)) {
  const header = { alg: "ES256", kid: keyId, typ: "JWT" };
  const payload = { iss: issuerId, iat: now, exp: now + TOKEN_TTL_SECONDS, aud: "appstoreconnect-v1" };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key = createPrivateKey(normalizePem(p8));
  // JWT wants the raw r||s signature, not DER.
  const sig = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(sig)}`;
}

// A credential is the env var itself or the file `<NAME>_FILE` points at.
export function readCredential(name, env = process.env, readFile = (p) => readFileSync(p, "utf-8")) {
  if (env[name]) return env[name];
  const file = env[`${name}_FILE`];
  if (file) return readFile(file).trim();
  throw new Error(`${name} is not set (set ${name} or ${name}_FILE)`);
}

export function loadCredentials(env = process.env, readFile) {
  return {
    keyId: readCredential("ASC_KEY_ID", env, readFile),
    issuerId: readCredential("ASC_ISSUER_ID", env, readFile),
    p8: readCredential("ASC_API_KEY_P8", env, readFile),
  };
}

export function buildsPath() {
  const q = new URLSearchParams({ "filter[app]": ASC_APP_ID, sort: "-uploadedDate", limit: "10" });
  return `/v1/builds?${q}`;
}

export function formatBuilds(body) {
  const rows = (body.data ?? []).map((b) => {
    const a = b.attributes ?? {};
    return `${a.version ?? "?"}\t${a.uploadedDate ?? "?"}\t${a.processingState ?? "?"}`;
  });
  return ["build\tuploaded\tprocessingState", ...rows].join("\n");
}

async function call(method, path, creds, fetchImpl) {
  const res = await fetchImpl(`${ASC_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${signJwt(creds)}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ASC ${method} ${path} → ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

// Returns the process exit code; output goes through `out` / `err`.
export async function run(argv, { env = process.env, fetchImpl = fetch, out = console.log, err = console.error, readFile } = {}) {
  try {
    const [cmd = "builds", method, path] = argv;
    if (cmd !== "builds" && cmd !== "api") throw new Error(`unknown command '${cmd}' (use: builds | api <METHOD> <path>)`);
    if (cmd === "api" && (!method || !path?.startsWith("/"))) throw new Error("usage: api <METHOD> </v1/path>");
    const creds = loadCredentials(env, readFile);
    if (cmd === "builds") {
      out(formatBuilds(await call("GET", buildsPath(), creds, fetchImpl)));
    } else {
      const body = await call(method.toUpperCase(), path, creds, fetchImpl);
      out(body === null ? "ok (no body)" : JSON.stringify(body, null, 2));
    }
    return 0;
  } catch (e) {
    err(`asc.mjs: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2));
}
