import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rm, readFile, stat } from "node:fs/promises";
import {
  isValidToken,
  isValidPairingCode,
  tokenMatches,
  parseBearer,
  isExemptPath,
  isPublicAssetPath,
  loadAuth,
  saveAuth,
  ensureAuth,
  createPairingRegistry,
  createAuthEngine,
  isLoopbackAddress,
  isLocalDirectRequest,
  queryTokenAllowedForPath,
  authorizationForRequest,
  QUERY_TOKEN_PATHS,
} from "./auth.mjs";
import { createDeviceRegistry } from "./devices.mjs";

const HEX32 = "0123456789abcdef0123456789abcdef";
const HEX32B = "fedcba9876543210fedcba9876543210";

// ----------------------------------------------------------------------------
// isValidToken
// ----------------------------------------------------------------------------

test("isValidToken accepts 32 lowercase hex only", () => {
  assert.equal(isValidToken(HEX32), true);
  assert.equal(isValidToken("a".repeat(32)), true);
  assert.equal(isValidToken("A".repeat(32)), false); // uppercase
  assert.equal(isValidToken("a".repeat(31)), false); // short
  assert.equal(isValidToken("a".repeat(33)), false); // long
  assert.equal(isValidToken("../etc/passwd"), false);
  assert.equal(isValidToken(""), false);
  assert.equal(isValidToken(null), false);
  assert.equal(isValidToken(undefined), false);
});

// ----------------------------------------------------------------------------
// isValidPairingCode
// ----------------------------------------------------------------------------

test("isValidPairingCode accepts exactly 6 digits", () => {
  assert.equal(isValidPairingCode("000000"), true);
  assert.equal(isValidPairingCode("123456"), true);
  assert.equal(isValidPairingCode("12345"), false); // 5 digits
  assert.equal(isValidPairingCode("1234567"), false); // 7 digits
  assert.equal(isValidPairingCode(" 123456 "), false); // whitespace
  assert.equal(isValidPairingCode("12345a"), false); // non-digit
  assert.equal(isValidPairingCode(123456), false); // not a string
  assert.equal(isValidPairingCode(""), false);
});

// ----------------------------------------------------------------------------
// tokenMatches (constant-time)
// ----------------------------------------------------------------------------

test("tokenMatches only for exact equal valid tokens", () => {
  assert.equal(tokenMatches(HEX32, HEX32), true);
  assert.equal(tokenMatches(HEX32, HEX32B), false);
  assert.equal(tokenMatches(HEX32, "a".repeat(32)), false);
  assert.equal(tokenMatches(HEX32, "bad"), false); // invalid presented
  assert.equal(tokenMatches("bad", HEX32), false); // invalid expected
  assert.equal(tokenMatches(null, HEX32), false);
});

// ----------------------------------------------------------------------------
// parseBearer
// ----------------------------------------------------------------------------

test("parseBearer extracts token from Authorization header", () => {
  assert.equal(parseBearer(`Bearer ${HEX32}`), HEX32);
  assert.equal(parseBearer(`bearer ${HEX32}`), HEX32); // case-insensitive scheme
  assert.equal(parseBearer(`  Bearer   ${HEX32}  `), HEX32); // extra spaces
  assert.equal(parseBearer(HEX32), HEX32); // bare token accepted
  assert.equal(parseBearer(""), null);
  assert.equal(parseBearer(null), null);
  assert.equal(parseBearer(42), null);
});

// ----------------------------------------------------------------------------
// isExemptPath
// ----------------------------------------------------------------------------

test("isExemptPath exempts only /auth pairing + /pair onboarding + /hook delivery + /pages hosting", () => {
  assert.equal(isExemptPath("/auth/pair"), true);
  assert.equal(isExemptPath("/auth/claim"), true);
  assert.equal(isExemptPath("/auth/check"), true);
  assert.equal(isExemptPath("/pair"), true);
  assert.equal(isExemptPath("/pair/qr.png"), true);
  assert.equal(isExemptPath("/pair/logo.png"), true);
  assert.equal(isExemptPath("/hook/deadbeef"), true);
  assert.equal(isExemptPath("/hook/"), true);
  // /pages/<sub> — hosted page (AI `serve_page` tool). Sandbox CSP keeps the
  // document in an opaque origin so it can't reach the box_token. Visitor
  // holds no token by definition.
  assert.equal(isExemptPath("/pages/foo"), true);
  assert.equal(isExemptPath("/pages/"), true);
  assert.equal(isExemptPath("/pages/my-design"), true);
  // /widgets/<id> — inline widget (AI `widget_show` tool). Auth-exempt by
  // design: an iframe/webview cannot send an Authorization header, and the id
  // is 256 bits of unguessable entropy. The management API is NOT exempt.
  assert.equal(isExemptPath("/widgets/" + "a".repeat(64)), true);
  assert.equal(isExemptPath("/widgets/"), true);
  // NOT exempt — these must be gated
  assert.equal(isExemptPath("/auth/status"), false);
  assert.equal(isExemptPath("/api/projects"), false);
  assert.equal(isExemptPath("/api/serve-page"), false); // management API is gated
  assert.equal(isExemptPath("/api/widgets"), false);    // management API is gated
  assert.equal(isExemptPath("/rpc/tmux"), false);
  assert.equal(isExemptPath("/events"), false);
  assert.equal(isExemptPath("/pair/other"), false); // narrow exemption: only the 3 exact paths
  assert.equal(isExemptPath("/pairx"), false);      // prefix attack guard
  assert.equal(isExemptPath("/pagesx"), false);     // prefix attack guard
  assert.equal(isExemptPath("/widgetsx"), false);   // prefix attack guard
  assert.equal(isExemptPath("/"), false);
  assert.equal(isExemptPath(null), false);
});

// ----------------------------------------------------------------------------
// isPublicAssetPath
// ----------------------------------------------------------------------------

test("isPublicAssetPath only exempts the favicon (web/PWA client retired, BET-559)", () => {
  assert.equal(isPublicAssetPath("/favicon.ico"), true);
  assert.equal(isPublicAssetPath("/"), false);
  assert.equal(isPublicAssetPath("/index.html"), false);
  assert.equal(isPublicAssetPath("/sw.js"), false);
  assert.equal(isPublicAssetPath("/manifest.webmanifest"), false);
  assert.equal(isPublicAssetPath("/assets/index-abc123.js"), false);
  assert.equal(isPublicAssetPath("/icons/icon-192.png"), false);
  assert.equal(isPublicAssetPath("/api/projects"), false);
  assert.equal(isPublicAssetPath("/rpc/tmux"), false);
  assert.equal(isPublicAssetPath("/events"), false);
  assert.equal(isPublicAssetPath(null), false);
});

// ----------------------------------------------------------------------------
// query-param token fallback — /events + /pty (BET-51; /pty re-added in BET-158)
// ----------------------------------------------------------------------------

test("queryTokenAllowedForPath allows /events and /pty only", () => {
  assert.equal(queryTokenAllowedForPath("/events"), true);
  // BET-158: /pty is back (binary-safe terminal WS that the relay bridges).
  assert.equal(queryTokenAllowedForPath("/pty"), true);
  // the retired voice-call WS no longer takes a query token
  assert.equal(queryTokenAllowedForPath("/call"), false);
  // every other route must present a real Bearer header
  assert.equal(queryTokenAllowedForPath("/api/projects"), false);
  assert.equal(queryTokenAllowedForPath("/rpc/tmux"), false);
  assert.equal(queryTokenAllowedForPath("/auth/status"), false);
  assert.equal(queryTokenAllowedForPath("/"), false);
  assert.equal(queryTokenAllowedForPath("/events/../api/projects"), false);
  // exactly the three paths, nothing more
  assert.deepEqual([...QUERY_TOKEN_PATHS].sort(), ["/events", "/pty"]);
});

test("authorizationForRequest: header always wins on any route", () => {
  // A real header is passed through verbatim regardless of path or query token.
  assert.equal(
    authorizationForRequest("/api/projects", `Bearer ${HEX32}`, "ignored"),
    `Bearer ${HEX32}`,
  );
  assert.equal(
    authorizationForRequest("/events", `Bearer ${HEX32}`, HEX32B),
    `Bearer ${HEX32}`,
  );
  assert.equal(
    authorizationForRequest("/pty", `Bearer ${HEX32}`, HEX32B),
    `Bearer ${HEX32}`,
  );
  // whitespace-only header is treated as absent → falls through to query rules
  assert.equal(authorizationForRequest("/events", "   ", HEX32), `Bearer ${HEX32}`);
  assert.equal(authorizationForRequest("/pty", "   ", HEX32), `Bearer ${HEX32}`);
});

test("authorizationForRequest: ?token= honored on /events AND /pty", () => {
  // stream paths: query token becomes a Bearer value
  assert.equal(authorizationForRequest("/events", "", HEX32), `Bearer ${HEX32}`);
  assert.equal(authorizationForRequest("/pty", "", HEX32), `Bearer ${HEX32}`);
  // any other route ignores ?token= entirely → empty (gate then 401s)
  assert.equal(authorizationForRequest("/api/projects", "", HEX32), "");
  assert.equal(authorizationForRequest("/rpc/tmux", null, HEX32), "");
  assert.equal(authorizationForRequest("/auth/status", "", HEX32), "");
});

test("authorizationForRequest: no header + no query token → empty", () => {
  assert.equal(authorizationForRequest("/events", "", ""), "");
  assert.equal(authorizationForRequest("/events", undefined, undefined), "");
  assert.equal(authorizationForRequest("/pty", null, null), "");
  assert.equal(authorizationForRequest("/api/projects", "", ""), "");
});

test("authorizationForRequest result feeds authorize() end-to-end", () => {
  const eng = engine({ auth: AUTH });
  // valid ?token= on /events → authorized
  const okAuth = authorizationForRequest("/events", "", AUTH.box_token);
  assert.equal(eng.authorize({ method: "GET", path: "/events", authorization: okAuth }).ok, true);
  // valid ?token= on /pty → authorized (BET-158 — relay → box /pty WS path)
  const ptyAuth = authorizationForRequest("/pty", "", AUTH.box_token);
  assert.equal(eng.authorize({ method: "GET", path: "/pty", authorization: ptyAuth }).ok, true);
  // same token as ?token= on a NON-stream route → not applied → 401
  const blockedAuth = authorizationForRequest("/api/projects", "", AUTH.box_token);
  const blocked = eng.authorize({ method: "GET", path: "/api/projects", authorization: blockedAuth });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 401);
});

// ----------------------------------------------------------------------------
// store: loadAuth / saveAuth / ensureAuth
// ----------------------------------------------------------------------------

function tmpPath(name) {
  return join(tmpdir(), `manta-auth-test-${process.pid}-${Date.now()}-${name}.json`);
}

test("loadAuth returns null for a missing file", () => {
  assert.equal(loadAuth(tmpPath("missing")), null);
});

test("saveAuth writes 0600 and loadAuth round-trips", async () => {
  const path = tmpPath("roundtrip");
  const auth = { box_id: HEX32, box_token: HEX32B, created_at: 123 };
  try {
    await saveAuth(auth, path);
    const st = await stat(path);
    // 0600 → owner rw only
    assert.equal(st.mode & 0o777, 0o600);
    const loaded = loadAuth(path);
    assert.deepEqual(loaded, auth);
  } finally {
    await rm(path, { force: true });
  }
});

test("loadAuth returns null on corrupt / invalid content", async () => {
  const path = tmpPath("corrupt");
  try {
    await saveAuth({ box_id: "not-hex", box_token: HEX32B }, path);
    assert.equal(loadAuth(path), null);
    await saveAuth({ box_id: HEX32 }, path); // missing token
    assert.equal(loadAuth(path), null);
  } finally {
    await rm(path, { force: true });
  }
});

test("ensureAuth generates + persists a fresh identity on first run, then is stable", async () => {
  const path = tmpPath("ensure");
  const load = () => loadAuth(path);
  const save = (a) => saveAuth(a, path);
  try {
    const first = await ensureAuth({ load, save, now: () => 42 });
    assert.equal(isValidToken(first.box_id), true);
    assert.equal(isValidToken(first.box_token), true);
    assert.equal(first.created_at, 42);
    // second call returns the SAME persisted identity (no regeneration)
    const second = await ensureAuth({ load, save });
    assert.deepEqual(second, first);
    // file actually exists on disk
    const onDisk = JSON.parse(await readFile(path, "utf-8"));
    assert.equal(onDisk.box_id, first.box_id);
  } finally {
    await rm(path, { force: true });
  }
});

test("ensureAuth is single-flight under concurrent first-run calls (BET-771)", async () => {
  // Regression for the check-then-act race: two concurrent first-run calls
  // must mint ONE shared identity, not two (where last-write-wins silently
  // swaps the box). Serialized by the internal mutex, the second call reloads
  // the store the first just wrote, so both observe the SAME box.
  const path = tmpPath("ensure-concurrent");
  const load = () => loadAuth(path);
  let saves = 0;
  const save = async (a) => {
    saves++;
    await saveAuth(a, path);
  };
  try {
    const [a, b] = await Promise.all([
      ensureAuth({ load, save }),
      ensureAuth({ load, save }),
    ]);
    assert.equal(isValidToken(a.box_id), true);
    assert.equal(isValidToken(a.box_token), true);
    assert.deepEqual(b, a); // both observe the SAME identity
    assert.equal(saves, 1); // minted + persisted exactly once
  } finally {
    await rm(path, { force: true });
  }
});

// ----------------------------------------------------------------------------
// pairing registry
// ----------------------------------------------------------------------------

test("pairing registry issues a 6-digit code and consumes it once", () => {
  const reg = createPairingRegistry();
  const { code } = reg.issue();
  assert.equal(isValidPairingCode(code), true);
  assert.equal(reg.hasActive(), true);
  assert.equal(reg.consume(code), true); // first consume ok
  assert.equal(reg.consume(code), false); // reuse rejected
  assert.equal(reg.hasActive(), false);
});

test("pairing registry rejects wrong / invalid codes", () => {
  const reg = createPairingRegistry();
  const { code } = reg.issue();
  const wrong = code === "000000" ? "111111" : "000000";
  assert.equal(reg.consume(wrong), false);
  assert.equal(reg.consume("bad"), false);
  assert.equal(reg.consume(null), false);
  // the real code still works — a wrong guess doesn't burn it
  assert.equal(reg.consume(code), true);
});

test("pairing registry expires codes after TTL", () => {
  let t = 1000;
  const reg = createPairingRegistry({ ttlMs: 500, now: () => t });
  const { code } = reg.issue();
  t = 1400; // within TTL
  assert.equal(reg.hasActive(), true);
  t = 1600; // past TTL
  assert.equal(reg.hasActive(), false);
  assert.equal(reg.consume(code), false);
});

test("issuing a new code supersedes the prior one", () => {
  const reg = createPairingRegistry();
  const first = reg.issue().code;
  const second = reg.issue().code;
  // first is invalidated even if it happened to differ
  if (first !== second) assert.equal(reg.consume(first), false);
  assert.equal(reg.consume(second), true);
});

// ----------------------------------------------------------------------------
// auth engine — authorize gate
// ----------------------------------------------------------------------------

const AUTH = { box_id: HEX32, box_token: HEX32B, created_at: 0 };

// SAFETY — build engines through this helper, never `createAuthEngine` directly.
//
// createAuthEngine's saveAuth DEFAULT targets the real box store
// (~/.manta/auth.json). revoke() with a MATCHING token therefore mints and
// persists a fresh identity there — so a revoke test written without injection
// rotates the box_id/box_token of whatever machine runs the suite.
// That is not hypothetical: on the dev box (which also hosts the self-hosted CI
// runner) every `npm test` regenerated the identity on disk while the running
// manta-server kept the old token in memory, so each manta-native AI tool —
// they re-read auth.json per call — started failing "unauthorized" while the
// paired UI, holding the in-memory token, kept working. The no-op writers below
// keep every engine's persistence side-effects off the real filesystem; the
// two round-trip tests that DO need persistence pass their own tmp-path
// writers through `opts`.
function engine(opts = {}) {
  return createAuthEngine({
    saveAuth: async () => {},
    // Fresh in-memory device registry with no-op persistence: keeps the
    // device store (devices.json) OFF the real/sandboxed filesystem and
    // isolates each engine so a claim/revoke in one test can't leak into
    // another. The primary device is seeded from the engine's auth box_token.
    devices: createDeviceRegistry({ load: () => null, save: async () => {}, now: () => 0 }),
    ...opts,
  });
}

test("createAuthEngine requires a valid identity", () => {
  assert.throws(() => createAuthEngine({ auth: null }));
  assert.throws(() => createAuthEngine({ auth: { box_id: "bad", box_token: HEX32 } }));
});

test("authorize gates data routes without a valid token", () => {
  const eng = engine({ auth: AUTH });
  // no token → 401
  let r = eng.authorize({ method: "GET", path: "/api/projects", authorization: "" });
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
  // wrong token → 401
  r = eng.authorize({
    method: "GET",
    path: "/api/projects",
    authorization: `Bearer ${HEX32}`,
  });
  assert.equal(r.ok, false);
  // correct token → ok
  r = eng.authorize({
    method: "GET",
    path: "/api/projects",
    authorization: `Bearer ${AUTH.box_token}`,
  });
  assert.equal(r.ok, true);
});

test("authorize allows exempt + preflight + public-asset paths without a token", () => {
  const eng = engine({ auth: AUTH });
  assert.equal(eng.authorize({ method: "OPTIONS", path: "/api/projects" }).ok, true);
  assert.equal(eng.authorize({ method: "GET", path: "/auth/pair" }).ok, true);
  assert.equal(eng.authorize({ method: "POST", path: "/auth/claim" }).ok, true);
  assert.equal(eng.authorize({ method: "GET", path: "/pair" }).ok, true);
  assert.equal(eng.authorize({ method: "GET", path: "/pair/qr.png" }).ok, true);
  assert.equal(eng.authorize({ method: "GET", path: "/pair/logo.png" }).ok, true);
  assert.equal(eng.authorize({ method: "POST", path: "/hook/abcd" }).ok, true);
  assert.equal(eng.authorize({ method: "GET", path: "/pages/foo" }).ok, true);
  assert.equal(eng.authorize({ method: "GET", path: "/widgets/" + "a".repeat(64) }).ok, true);
  // BET-559: the web/PWA client is retired, so the SPA shell ("/") and its
  // Vite /assets/* bundle are no longer public assets — they are gated now.
  assert.equal(eng.authorize({ method: "GET", path: "/" }).ok, false);
  assert.equal(eng.authorize({ method: "GET", path: "/assets/x.js" }).ok, false);
  // /auth/status is NOT exempt → gated
  assert.equal(eng.authorize({ method: "GET", path: "/auth/status" }).ok, false);
  // /pair/other is NOT exempt — narrow allowlist
  assert.equal(eng.authorize({ method: "GET", path: "/pair/other" }).ok, false);
  // /api/serve-page is NOT exempt — management API must be gated
  assert.equal(eng.authorize({ method: "GET", path: "/api/serve-page" }).ok, false);
  // /api/widgets is NOT exempt — management API must be gated
  assert.equal(eng.authorize({ method: "POST", path: "/api/widgets" }).ok, false);
  // a POST to an asset-looking path is still gated (assets are GET-only)
  assert.equal(eng.authorize({ method: "POST", path: "/assets/x.js" }).ok, false);
});

test("authorize allows everything when enforcement is disabled", () => {
  const eng = engine({ auth: AUTH, enforce: false });
  assert.equal(eng.authorize({ method: "GET", path: "/api/projects", authorization: "" }).ok, true);
  assert.equal(eng.authorize({ method: "POST", path: "/rpc/tmux", authorization: "" }).ok, true);
});

// ----------------------------------------------------------------------------
// auth engine — pair / claim handshake
// ----------------------------------------------------------------------------

test("pair mints a code + box_id; claim exchanges a valid code for the token", () => {
  const eng = engine({ auth: AUTH });
  const p = eng.pair();
  assert.equal(p.ok, true);
  assert.equal(isValidPairingCode(p.pairing_code), true);
  assert.equal(p.box_id, AUTH.box_id);

  const c = eng.claim({ pairing_code: p.pairing_code });
  assert.equal(c.ok, true);
  assert.equal(c.box_token, AUTH.box_token);
  assert.equal(c.box_id, AUTH.box_id);
});

test("claim is one-time and rejects reused / wrong / malformed codes", () => {
  const eng = engine({ auth: AUTH });
  const { pairing_code } = eng.pair();

  // reused code → 403
  eng.claim({ pairing_code });
  const reused = eng.claim({ pairing_code });
  assert.equal(reused.ok, false);
  assert.equal(reused.status, 403);

  // malformed code → 400
  const bad = eng.claim({ pairing_code: "abc" });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);

  // wrong (valid-shape) code → 403
  eng.pair();
  const wrong = eng.claim({ pairing_code: "999999" });
  // could be right by 1-in-1e6 chance; assert only the shape of a rejection path
  if (!wrong.ok) assert.equal(wrong.status, 403);
});

test("claim rejects an expired code", () => {
  let t = 0;
  const eng = engine({ auth: AUTH, ttlMs: 100, now: () => t });
  const { pairing_code } = eng.pair();
  t = 200; // past TTL
  const r = eng.claim({ pairing_code });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
});

// ----------------------------------------------------------------------------
// auth engine — check (BET-699: /pair page validates WITHOUT consuming)
// ----------------------------------------------------------------------------

test("check approves the active code and does NOT consume it", () => {
  const eng = engine({ auth: AUTH });
  const { pairing_code } = eng.pair();

  const c = eng.check({ pairing_code });
  assert.equal(c.ok, true);
  assert.equal(c.box_id, AUTH.box_id);

  // The code is still claimable after check — proving it was never consumed.
  const claim = eng.claim({ pairing_code });
  assert.equal(claim.ok, true);
  assert.equal(claim.box_token, AUTH.box_token);
});

test("check rejects a wrong code but the active code still claims afterwards", () => {
  const eng = engine({ auth: AUTH });
  const { pairing_code } = eng.pair();

  const wrong = eng.check({ pairing_code: "999999" });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.status, 403);

  // A non-matching check must NOT consume the real code.
  const claim = eng.claim({ pairing_code });
  assert.equal(claim.ok, true);
});

test("check rejects an expired code", () => {
  let t = 0;
  const eng = engine({ auth: AUTH, ttlMs: 100, now: () => t });
  const { pairing_code } = eng.pair();
  t = 200; // past TTL
  const r = eng.check({ pairing_code });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
});

test("check rejects a malformed code", () => {
  const eng = engine({ auth: AUTH });
  const r = eng.check({ pairing_code: "abc" });
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
});

test("repeated check calls never consume the code", () => {
  const eng = engine({ auth: AUTH });
  const { pairing_code } = eng.pair();

  for (let i = 0; i < 5; i++) {
    const c = eng.check({ pairing_code });
    assert.equal(c.ok, true);
  }
  // Still claimable after 5 good checks.
  const claim = eng.claim({ pairing_code });
  assert.equal(claim.ok, true);
});

// ----------------------------------------------------------------------------
// auth engine — revoke (BET-357 §2: "remove this box from the device")
// ----------------------------------------------------------------------------
//
// revoke() is the per-device "forget this box" handshake. The contract
// (from the issue spec + the DELETE /auth/revoke handler in index.mjs):
//
//   no token presented           → 401 unauthorized
//   token is not 32-hex          → 400 malformed token
//   token is 32-hex but wrong    → 401 unauthorized
//   token is 32-hex and matches  → 200, deletes box_token from
//                                   ~/.manta/auth.json, mints a fresh
//                                   identity in place so the engine's
//                                   subsequent authorize/claim calls use
//                                   the new token (the OLD one is dead
//                                   from this instant).

test("revoke: no token presented → 401", async () => {
  const eng = engine({ auth: AUTH });
  const r = await eng.revoke({});
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
});

test("revoke: empty-string token → 401", async () => {
  const eng = engine({ auth: AUTH });
  const r = await eng.revoke({ token: "" });
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
});

test("revoke: malformed token (not 32-hex) → 400", async () => {
  const eng = engine({ auth: AUTH });
  const r = await eng.revoke({ token: "not-32-hex" });
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
  // The malformed path returns BEFORE the token compare — so the box's
  // own token is NOT exposed to a malformed-token caller (no partial leak).
  // We assert that by checking that the engine's authorize() gate still
  // accepts the real token afterwards (no rotation happened).
  const gate = eng.authorize({
    method: "GET",
    path: "/api/projects",
    authorization: `Bearer ${AUTH.box_token}`,
  });
  assert.equal(gate.ok, true);
});

test("revoke: 32-hex token that doesn't match → 401, no rotation", async () => {
  const eng = engine({ auth: AUTH });
  const wrong = "a".repeat(32);
  const r = await eng.revoke({ token: wrong });
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
  // Same leak guard as the malformed case: the engine's token is intact.
  const gate = eng.authorize({
    method: "GET",
    path: "/api/projects",
    authorization: `Bearer ${AUTH.box_token}`,
  });
  assert.equal(gate.ok, true);
});

test("revoke: a present-but-blank device_id → 400, never a whole-box reset", async () => {
  for (const device_id of ["", "   ", 42]) {
    const eng = engine({ auth: AUTH });
    const r = await eng.revoke({ token: AUTH.box_token, device_id });
    assert.equal(r.ok, false, `device_id=${JSON.stringify(device_id)}`);
    assert.equal(r.status, 400);
    // No rotation happened: the box token still authorizes.
    const gate = eng.authorize({
      method: "GET",
      path: "/api/projects",
      authorization: `Bearer ${AUTH.box_token}`,
    });
    assert.equal(gate.ok, true);
  }
});

test("revoke: valid token deletes box_token from auth.json (BET-357 §2)", async () => {
  // Live FS round-trip: write a real auth.json, build the engine around it,
  // revoke, and assert the file no longer authenticates the OLD token. The
  // engine's in-memory state is also rotated (verified by subsequent
  // authorize() calls).
  const path = tmpPath("revoke-roundtrip");
  const initial = { box_id: HEX32, box_token: HEX32B, created_at: 1000 };
  await saveAuth(initial, path);
  const eng = engine({
    auth: initial,
    saveAuth: (a) => saveAuth(a, path),
  });

  const r = await eng.revoke({ token: HEX32B });
  assert.equal(r.ok, true);
  assert.equal(isValidToken(r.box_id), true);
  // The new box_id MUST differ from the old one — otherwise we'd be reusing
  // the identity, which defeats the point of "remove this box".
  assert.notEqual(r.box_id, HEX32);

  // On-disk file: the OLD token must no longer authorize. We re-read the
  // file (instead of trusting the in-memory mutation) so the test pins the
  // actual persistence behavior, not just the engine's bookkeeping.
  const onDisk = JSON.parse(await readFile(path, "utf-8"));
  assert.equal(onDisk.box_id, r.box_id);
  assert.notEqual(onDisk.box_token, HEX32B);
  assert.equal(isValidToken(onDisk.box_token), true);

  // In-memory rotation: subsequent authorize() with the OLD token fails.
  const blocked = eng.authorize({
    method: "GET",
    path: "/api/projects",
    authorization: `Bearer ${HEX32B}`,
  });
  assert.equal(blocked.ok, false);
  // ...and the NEW token (whatever was just written) authorizes.
  const ok2 = eng.authorize({
    method: "GET",
    path: "/api/projects",
    authorization: `Bearer ${onDisk.box_token}`,
  });
  assert.equal(ok2.ok, true);

  await rm(path, { force: true });
});

test("revoke: whole-box reset is a single atomic store write (BET-771)", async () => {
  // Regression for the old delete-then-save pair. The on-disk store must
  // transition old → fresh in ONE write (writeJsonAtomic's temp-then-rename),
  // never pass through a window where the file is absent — a power-fail there
  // would leave no store and a reboot would mint a whole new identity.
  const path = tmpPath("revoke-atomic");
  const initial = { box_id: HEX32, box_token: HEX32B, created_at: 1000 };
  await saveAuth(initial, path);
  let writes = 0;
  const eng = engine({
    auth: initial,
    saveAuth: (a) => {
      writes++;
      return saveAuth(a, path);
    },
  });

  const r = await eng.revoke({ token: HEX32B });
  assert.equal(r.ok, true);
  assert.equal(writes, 1); // exactly one store write — no separate delete step
  assert.equal(isValidToken(r.box_id), true);
  assert.notEqual(r.box_id, HEX32);
  // The store still exists (atomically replaced, never removed) and holds the
  // fresh identity — no "missing store → reboot re-mints a new box" gap.
  const onDisk = loadAuth(path);
  assert.notEqual(onDisk, null);
  assert.equal(onDisk.box_id, r.box_id);
  assert.notEqual(onDisk.box_token, HEX32B);
  assert.equal(isValidToken(onDisk.box_token), true);

  await rm(path, { force: true });
});

test("revoke: pair + claim after revoke returns the NEW identity, not the old one", async () => {
  // End-to-end: a real revoke is followed by a fresh pair+claim. The claim
  // must surface the new identity (so any device that re-pairs next gets a
  // working token, not the dead old one). This pins the "next install mints
  // a new one" semantics from the spec.
  const path = tmpPath("revoke-claim-roundtrip");
  const initial = { box_id: HEX32, box_token: HEX32B, created_at: 1000 };
  await saveAuth(initial, path);
  const eng = engine({
    auth: initial,
    saveAuth: (a) => saveAuth(a, path),
  });

  await eng.revoke({ token: HEX32B });

  // Now mint a code and claim it — must yield the NEW token (which the
  // engine wrote to disk during the revoke).
  const { pairing_code } = eng.pair();
  const claimed = eng.claim({ pairing_code });
  assert.equal(claimed.ok, true);
  assert.notEqual(claimed.box_token, HEX32B);
  assert.equal(isValidToken(claimed.box_token), true);

  await rm(path, { force: true });
});

test("revoke: clears any active pairing code (the old identity's code is moot)", async () => {
  // Issue a code before revoke, then revoke. The pre-existing code must be
  // invalidated — otherwise a code minted under the OLD identity would
  // authorize the OLD token (which nothing holds anymore).
  const eng = engine({ auth: AUTH });
  const { pairing_code: stale } = eng.pair();
  assert.equal(eng.hasActivePairing(), true);

  await eng.revoke({ token: AUTH.box_token });

  assert.equal(eng.hasActivePairing(), false);
  const staleClaim = eng.claim({ pairing_code: stale });
  assert.equal(staleClaim.ok, false);
});

// ----------------------------------------------------------------------------
// isLoopbackAddress / isLocalDirectRequest — REGRESSION for the /auth/pair hole
// (unauthenticated remote minting = box_token theft in 2 requests)
// ----------------------------------------------------------------------------

test("isLoopbackAddress accepts v4/v6 loopback forms only", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("127.1.2.3"), true); // whole /8
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true); // v4-mapped
  assert.equal(isLoopbackAddress("::FFFF:127.0.0.1"), true); // case-insensitive
  assert.equal(isLoopbackAddress("192.168.1.10"), false);
  assert.equal(isLoopbackAddress("10.0.0.1"), false);
  assert.equal(isLoopbackAddress("::ffff:10.0.0.1"), false);
  assert.equal(isLoopbackAddress("1270.0.0.1"), false);
  assert.equal(isLoopbackAddress(""), false);
  assert.equal(isLoopbackAddress(null), false);
  assert.equal(isLoopbackAddress(undefined), false);
});

test("isLocalDirectRequest allows a clean loopback request", () => {
  assert.equal(
    isLocalDirectRequest({ remoteAddress: "127.0.0.1", headers: {} }),
    true,
  );
  assert.equal(
    isLocalDirectRequest({
      remoteAddress: "::1",
      headers: { "user-agent": "curl/8.0", accept: "*/*" },
    }),
    true,
  );
});

test("isLocalDirectRequest rejects non-loopback sockets", () => {
  assert.equal(
    isLocalDirectRequest({ remoteAddress: "192.168.1.50", headers: {} }),
    false,
  );
  assert.equal(isLocalDirectRequest({ remoteAddress: undefined, headers: {} }), false);
  assert.equal(isLocalDirectRequest({}), false);
  assert.equal(isLocalDirectRequest(), false);
});

test("REGRESSION: loopback + proxy forwarding headers is NOT local (cloudflared)", () => {
  // cloudflared runs ON the box and proxies public traffic to 127.0.0.1:8787 —
  // the socket is loopback but the tunnel edge injects these headers, and an
  // external attacker cannot strip them. Each one alone must flip the verdict.
  const base = { remoteAddress: "127.0.0.1" };
  for (const h of [
    "x-forwarded-for",
    "x-forwarded-host",
    "x-real-ip",
    "cf-connecting-ip",
    "cf-ray",
    "forwarded",
  ]) {
    assert.equal(
      isLocalDirectRequest({ ...base, headers: { [h]: "203.0.113.7" } }),
      false,
      `header ${h} must mark the request non-local`,
    );
  }
  // empty-string header value does not count as forwarded
  assert.equal(
    isLocalDirectRequest({ ...base, headers: { "x-forwarded-for": "" } }),
    true,
  );
});

// ----------------------------------------------------------------------------
// ----------------------------------------------------------------------------
// Distinct-device claims — keyed on device_id / name, not a verify code
// ----------------------------------------------------------------------------
//
// A claim carrying `device_id` OR `name` provisions/resumes a DISTINCT device
// in the Stage-2 registry (never the desktop's own primary token); a bare
// claim resumes the primary. A stray `verify` field (old clients) is ignored.

test("a claim carrying only a name provisions a DISTINCT device, never the primary token", () => {
  const eng = engine({ auth: AUTH });
  const p = eng.pair();
  const c = eng.claim({ pairing_code: p.pairing_code, name: "Antoine's iPhone" });
  assert.equal(c.ok, true);
  // distinct token, not the desktop's shared box_token
  assert.equal(c.box_token !== AUTH.box_token, true);
  assert.equal(isValidToken(c.box_token), true);
});

test("a claim with a device_id twice RESUMES the same device (same distinct token)", () => {
  const eng = engine({ auth: AUTH });
  const p1 = eng.pair();
  const first = eng.claim({ pairing_code: p1.pairing_code, name: "device" });
  assert.equal(first.ok, true);
  const p2 = eng.pair();
  const resumed = eng.claim({ pairing_code: p2.pairing_code, device_id: first.device_id });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.device_id, first.device_id);
  assert.equal(resumed.box_token, first.box_token);
});

test("a bare claim (no device_id/name) resumes the PRIMARY (back-compat)", () => {
  const eng = engine({ auth: AUTH });
  const p = eng.pair();
  const c = eng.claim({ pairing_code: p.pairing_code });
  assert.equal(c.ok, true);
  // legacy path returns the desktop's own shared token, unchanged
  assert.equal(c.box_token, AUTH.box_token);
});

test("a stray `verify` field + name still claims OK as a distinct device (tolerance lock)", () => {
  const eng = engine({ auth: AUTH });
  const p = eng.pair();
  const c = eng.claim({ pairing_code: p.pairing_code, name: "legacy-phone", verify: "K7Q2" });
  assert.equal(c.ok, true);
  assert.equal(c.box_token !== AUTH.box_token, true);
});

test("BET-493: minting a replacement code supersedes a still-valid prior code (panel auto-rotate)", () => {
  const eng = engine({ auth: AUTH });
  const first = eng.pair();
  const second = eng.pair(); // panel re-mint before the first timed out
  // the prior code is dead even though it hadn't expired
  const old = eng.claim({ pairing_code: first.pairing_code, device_id: "resume-me" });
  assert.equal(old.ok, false);
  const ok = eng.claim({ pairing_code: second.pairing_code, device_id: "resume-me" });
  assert.equal(ok.ok, true);
});

test("BET-493: a refresh on expiry invalidates the prior code", () => {
  let t = 0;
  const eng = engine({ auth: AUTH, ttlMs: 100, now: () => t });
  const first = eng.pair();
  t = 200; // past TTL — first code has expired
  const expired = eng.claim({ pairing_code: first.pairing_code, device_id: "resume-me" });
  assert.equal(expired.ok, false);
  const second = eng.pair(); // panel refresh while open
  assert.notEqual(second.pairing_code, first.pairing_code);
  const ok = eng.claim({ pairing_code: second.pairing_code, device_id: "resume-me" });
  assert.equal(ok.ok, true);
});

test("BET-493: a distinct-device claim leaves the primary (desktop) and existing devices undisturbed", () => {
  const devices = createDeviceRegistry({ load: () => null, save: async () => {}, now: () => 0 });
  const eng = engine({ auth: AUTH, devices });
  assert.equal(devices.authorize(AUTH.box_token) != null, true); // desktop works pre-join
  const p = eng.pair();
  const c = eng.claim({ pairing_code: p.pairing_code, name: "phone" });
  assert.equal(c.ok, true);
  // the desktop's own token still authorizes after the joiner joined
  assert.equal(devices.authorize(AUTH.box_token) != null, true);
  assert.equal(
    eng.authorize({ method: "GET", path: "/api/projects", authorization: `Bearer ${AUTH.box_token}` }).ok,
    true,
  );
  // listDevices shows both the primary and the joiner (public metadata)
  const list = eng.listDevices();
  assert.equal(list.some((d) => d.primary), true);
  assert.equal(list.some((d) => d.device_id === c.device_id), true);
  // the engine passes the caller's bearer through: only the joiner's row is current
  const asJoiner = eng.listDevices({ currentToken: c.box_token });
  assert.deepEqual(asJoiner.filter((d) => d.current).map((d) => d.device_id), [c.device_id]);
  assert.equal(eng.listDevices().some((d) => d.current), false);
});

// ----------------------------------------------------------------------------
// Minting a pairing code takes a POST with a custom header (a browser page on the box can't send one cross-origin
// without a preflight, and the preflight is refused), and never an Origin
// ----------------------------------------------------------------------------

test("pairMintRefusal: POST with X-Manta-Pair: 1, no Origin and the box token is allowed; anything else is refused with its status", async () => {
  const { pairMintRefusal, PAIR_HEADER } = await import("./auth.mjs");
  assert.equal(PAIR_HEADER, "x-manta-pair");
  const isBoxToken = () => true; // the token check has its own tests below
  const ok = { method: "POST", headers: { "x-manta-pair": "1" }, isBoxToken };
  assert.equal(pairMintRefusal(ok), null);
  assert.equal(pairMintRefusal({ method: "POST", headers: { "x-manta-pair": "1", "user-agent": "curl/8" }, isBoxToken }), null);
  // a GET (the old form, and what a page's <img>/fetch could send) is 405
  assert.deepEqual(pairMintRefusal({ method: "GET", headers: { "x-manta-pair": "1" }, isBoxToken }), { status: 405, error: "use POST with the X-Manta-Pair: 1 header", allow: "POST" });
  assert.equal(pairMintRefusal({ method: "GET", headers: {}, isBoxToken }).status, 405);
  assert.equal(pairMintRefusal({ method: "DELETE", headers: { "x-manta-pair": "1" }, isBoxToken }).status, 405);
  // a POST without the header (a plain form post from a web page) is refused
  assert.equal(pairMintRefusal({ method: "POST", headers: {}, isBoxToken }).status, 403);
  assert.equal(pairMintRefusal({ method: "POST", headers: { "x-manta-pair": "0" }, isBoxToken }).status, 403);
  assert.equal(pairMintRefusal({ method: "POST", headers: { "x-manta-pair": "yes" }, isBoxToken }).status, 403);
  // a browser always sends Origin on a cross-origin request; the CLI never does
  assert.equal(pairMintRefusal({ method: "POST", headers: { "x-manta-pair": "1", origin: "https://evil.example" }, isBoxToken }).status, 403);
  assert.equal(pairMintRefusal({ method: "POST", headers: { "x-manta-pair": "1", origin: "null" }, isBoxToken }).status, 403);
  assert.deepEqual(pairMintRefusal(), pairMintRefusal({}));
});

// ----------------------------------------------------------------------------
// BET #77: minting a pairing code needs the BOX TOKEN, not just a local request. Any process on the box can reach
// 127.0.0.1; only the box's own `manta pair` reads the token.
// ----------------------------------------------------------------------------

const PAIR_OWNER_ONLY = "Pairing codes can only be minted by the box owner's `manta pair` command.";

test("pairMintRefusal: a local mint without the box token is refused 403 with the owner-only message", async () => {
  const { pairMintRefusal } = await import("./auth.mjs");
  const eng = engine({ auth: { ...AUTH } });
  const base = { method: "POST", isBoxToken: eng.isBoxToken };
  // no Authorization header at all (what any local process without the token sends)
  assert.deepEqual(pairMintRefusal({ ...base, headers: { "x-manta-pair": "1" } }), { status: 403, error: PAIR_OWNER_ONLY });
  // a wrong token, a malformed one and an empty one
  for (const authorization of [`Bearer ${HEX32}`, "Bearer nope", "Bearer ", ""]) {
    assert.deepEqual(pairMintRefusal({ ...base, headers: { "x-manta-pair": "1", authorization } }), { status: 403, error: PAIR_OWNER_ONLY });
  }
  // no token check wired in: fail closed
  assert.deepEqual(pairMintRefusal({ method: "POST", headers: { "x-manta-pair": "1", authorization: `Bearer ${AUTH.box_token}` } }), { status: 403, error: PAIR_OWNER_ONLY });
});

test("pairMintRefusal: a local mint carrying the box token is allowed", async () => {
  const { pairMintRefusal } = await import("./auth.mjs");
  const eng = engine({ auth: { ...AUTH } });
  const headers = { "x-manta-pair": "1", authorization: `Bearer ${AUTH.box_token}` };
  assert.equal(pairMintRefusal({ method: "POST", headers, isBoxToken: eng.isBoxToken }), null);
  // the other refusals still win: a web page (Origin) holding the token is still refused
  assert.equal(pairMintRefusal({ method: "POST", headers: { ...headers, origin: "https://evil.example" }, isBoxToken: eng.isBoxToken }).status, 403);
});

test("engine.isBoxToken: only the current box token passes, and a whole-box reset kills the old one", async () => {
  const eng = engine({ auth: { ...AUTH } });
  assert.equal(eng.isBoxToken(`Bearer ${AUTH.box_token}`), true);
  assert.equal(eng.isBoxToken(AUTH.box_token), true); // bare token, as parseBearer allows
  assert.equal(eng.isBoxToken(`Bearer ${HEX32}`), false);
  assert.equal(eng.isBoxToken(undefined), false);
  assert.equal(eng.isBoxToken(""), false);
  // a per-device token is a device credential, not the box owner's
  const joined = eng.claim({ pairing_code: eng.pair().pairing_code, device_id: "phone-1" });
  assert.equal(eng.isBoxToken(`Bearer ${joined.box_token}`), false);
  await eng.revoke({ token: AUTH.box_token });
  assert.equal(eng.isBoxToken(`Bearer ${AUTH.box_token}`), false);
});
