// asc.test.mjs — node:test cases for scripts/release/asc.mjs (no network, no live secrets).

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { normalizePem, signJwt, readCredential, run, buildsPath, ASC_APP_ID } from "./asc.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" });
// What the Secrets card hands back: header/footer kept, every newline a space.
const FLATTENED = PEM.trim().replace(/\n/g, " ");
const creds = { keyId: "KEY123", issuerId: "issuer-uuid", p8: FLATTENED };
const decode = (s) => JSON.parse(Buffer.from(s, "base64url").toString());

test("normalizePem rebuilds a parseable PEM from a space-flattened .p8", () => {
  assert.equal(normalizePem(FLATTENED), PEM);
});

test("normalizePem rejects text with no private key block", () => {
  assert.throws(() => normalizePem("not a key"), /BEGIN .* PRIVATE KEY/);
});

test("signJwt makes an ES256 token Apple accepts: claims, kid, verifiable r||s signature", () => {
  const jwt = signJwt(creds, 1_000_000);
  const [h, p, s] = jwt.split(".");
  assert.deepEqual(decode(h), { alg: "ES256", kid: "KEY123", typ: "JWT" });
  assert.deepEqual(decode(p), { iss: "issuer-uuid", iat: 1_000_000, exp: 1_000_600, aud: "appstoreconnect-v1" });
  assert.equal(Buffer.from(s, "base64url").length, 64);
  assert.ok(verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")));
});

test("readCredential prefers the env value, then <NAME>_FILE, else fails loudly", () => {
  assert.equal(readCredential("X", { X: "v", X_FILE: "/f" }, () => "file"), "v");
  assert.equal(readCredential("X", { X_FILE: "/f" }, () => "file\n"), "file");
  assert.throws(() => readCredential("X", {}), /X is not set/);
});

const env = { ASC_KEY_ID: "KEY123", ASC_ISSUER_ID: "issuer-uuid", ASC_API_KEY_P8: FLATTENED };

test("builds lists processing state from the ASC builds endpoint with a Bearer JWT", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ attributes: { version: "42", uploadedDate: "2026-12-01", processingState: "VALID" } }] }) };
  };
  const lines = [];
  const code = await run([], { env, fetchImpl, out: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.equal(seen.url, `https://api.appstoreconnect.apple.com${buildsPath()}`);
  assert.match(buildsPath(), new RegExp(`filter%5Bapp%5D=${ASC_APP_ID}`));
  assert.match(seen.init.headers.Authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.match(lines[0], /42\t2026-12-01\tVALID/);
});

test("api DELETE sends the method and path it was given", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, method: init.method };
    return { ok: true, status: 204, text: async () => "" };
  };
  const code = await run(["api", "delete", "/v1/certificates/ABC"], { env, fetchImpl, out: () => {} });
  assert.equal(code, 0);
  assert.deepEqual(seen, { url: "https://api.appstoreconnect.apple.com/v1/certificates/ABC", method: "DELETE" });
});

test("an ASC error status exits 1 and says why", async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, text: async () => "NOT_AUTHORIZED" });
  const errs = [];
  const code = await run(["builds"], { env, fetchImpl, err: (l) => errs.push(l) });
  assert.equal(code, 1);
  assert.match(errs[0], /401.*NOT_AUTHORIZED/);
});

test("missing credentials exit 1 naming the missing variable", async () => {
  const errs = [];
  const code = await run([], { env: {}, fetchImpl: async () => assert.fail("must not call ASC"), err: (l) => errs.push(l) });
  assert.equal(code, 1);
  assert.match(errs[0], /ASC_KEY_ID is not set/);
});
