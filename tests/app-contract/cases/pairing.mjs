// Area: pairing and version. The apps' first contact with a box: pair, read the version/capabilities, see devices, unpair.
// The pairing endpoints are rate limited (10 hits then 0.2/s): this area stays under 8 hits on /auth/*.

import { sleep } from "./_kit.mjs";

// The capability names a desktop or iOS build gates a feature on: losing one hides that feature. A new one is not a change to them.
const GATED_CAPABILITIES = [
  "chat-cards-1", "artifacts-list-1", "models-table-1", "models-picker-1", "models-unidentified-1", "models-price-form-1",
  "ledger-view-1", "optimizer-view-1", "usage-resume-view-1", "usage-alerts-1", "usage-window-tone-1", "search-scope-all-1",
  "forge-pr-view-1", "forge-diff-view-1", "forge-inbox-view-1", "forge-messages-1", "cache-stale-at-1",
  "context-selected-model-1", "devices-view-1", "forge-status-secondary-1", "update-targets-view-1", "upgrade-view-1",
  "launchers-flags-1", "accounts-copy-1", "sessions-naming-1", "forge-clone-view-1", "sessions-close-1",
  "sessions-window-status-1", "transcript-view-1", "questions-plan-1", "transcript-runs-1", "work-reads-1", "needs-context-1",
];

export const cases = [
  {
    id: "pairing-flow",
    area: "pairing",
    title: "mint a code, check it, claim it as a new device, list devices, unpair that device",
    surfaces: ["rpc:auth:pair", "http:POST /auth/claim", "http:GET /auth/devices", "http:DELETE /auth/revoke"],
    async run(ctx) {
      const unauth = await ctx.http("POST", "/rpc/config:get", { auth: false, body: { args: [] }, name: "rpc without a token", mode: "exact" });
      ctx.expect(unauth.status === 401, `an /rpc call without a token must be refused 401, got ${unauth.status}`);

      const minted = await ctx.rpc("auth:pair", [], { name: "mint a pairing code (authenticated rpc)", mode: "schema" });
      ctx.expect(minted.status === 200 && /^\d{6}$/.test(String(minted.result?.pairingCode)), `auth:pair must return a 6-digit pairingCode, got ${JSON.stringify(minted.body)}`);
      const code = minted.result.pairingCode;

      const check = await ctx.http("POST", "/auth/check", { auth: false, body: { pairing_code: code }, name: "check the code without consuming it" });
      ctx.expect(check.status === 200 && check.body?.box_id, "auth/check must validate a live code");

      const wrong = await ctx.http("POST", "/auth/claim", { auth: false, body: { pairing_code: "000000", name: "nobody" }, name: "claim with a wrong code" });
      ctx.expect(wrong.status >= 400 && wrong.status < 500, `a wrong code must be refused 4xx, got ${wrong.status}`);

      const claim = await ctx.http("POST", "/auth/claim", { auth: false, body: { pairing_code: code, name: "contract-phone" }, name: "claim the code as a named device" });
      ctx.expect(claim.status === 200 && /^[0-9a-f]{32}$/.test(claim.body?.box_token) && claim.body?.device_id, "a claim returns box_token, box_id and device_id");
      ctx.alias("hex32", claim.body.box_token, "device-token");
      ctx.alias("hex32", claim.body.device_id, "device-id");
      const deviceToken = claim.body.box_token;

      const reuse = await ctx.http("POST", "/auth/claim", { auth: false, body: { pairing_code: code, name: "again" }, name: "claim the same code twice" });
      ctx.expect(reuse.status >= 400 && reuse.status < 500, `a used code must be refused 4xx, got ${reuse.status}`);

      const asDevice = { headers: { authorization: `Bearer ${deviceToken}` }, auth: false };
      const devices = await ctx.http("GET", "/auth/devices", { ...asDevice, name: "list devices as the new device", unordered: ["body.devices[]"], volatile: ["body.devices[].last_seen", "body.devices[].created_at"] });
      ctx.expect(devices.status === 200 && devices.body.devices.some((d) => d.name === "contract-phone" && d.current === true), "the claimed device lists itself as current");

      // per-device revoke: ?device_id= names ONE device (the desktop's "linked devices" list); everyone else keeps working
      const revoke = await ctx.http("DELETE", `/auth/revoke?device_id=${claim.body.device_id}`, { name: "revoke one device (the primary token removes it)" });
      ctx.expect(revoke.status === 200 && revoke.body?.reset === false, `a per-device revoke must succeed without a reset, got ${revoke.status} ${JSON.stringify(revoke.body)}`);

      await sleep(200);
      const after = await ctx.http("GET", "/auth/devices", { ...asDevice, name: "the revoked token no longer works", mode: "status" });
      ctx.expect(after.status === 401, `a revoked device token must be refused 401, got ${after.status}`);
    },
  },
  {
    id: "version-and-upgrade",
    area: "pairing",
    title: "capability read, upgrade status, update and changelog reads",
    surfaces: [
      "http:GET /api/version", "http:GET /api/upgrade", "http:POST /api/upgrade", "http:POST /api/upgrade/:param", "http:POST /api/upgrade/reclaim", "http:GET /api/upgrade/reclaim",
      "rpc:server:version", "rpc:server:update-check", "rpc:server:changelog", "rpc:server:cli-update",
      "rpc:plugins:registry", "http:GET /api/plugins/registry",
    ],
    async run(ctx) {
      const v = await ctx.http("GET", "/api/version", { name: "GET /api/version", volatile: ["body.version", "body.opencodeVersion", "body.opencode.version", "body.capabilities"] });
      ctx.expect(v.status === 200 && Array.isArray(v.body.capabilities) && typeof v.body.minClient === "string", "version carries minClient and capabilities");
      const missing = GATED_CAPABILITIES.filter((c) => !v.body.capabilities.includes(c));
      ctx.expect(missing.length === 0, `the capability names the apps gate on are advertised, missing: ${missing.join(", ")}`);
      await ctx.rpc("server:version", [], { mode: "schema", name: "server:version" });
      await ctx.http("GET", "/api/upgrade", { mode: "schema", name: "GET /api/upgrade" });
      await ctx.http("POST", "/api/upgrade", { body: { action: "nope" }, mode: "status", name: "POST /api/upgrade with an unknown action" });
      await ctx.http("POST", "/api/upgrade/retry", { body: {}, mode: "status", name: "retry an upgrade when none is running" });
      await ctx.http("POST", "/api/upgrade/rollback", { body: {}, mode: "status", name: "roll back when there is nothing to roll back" });
      await ctx.http("GET", "/api/upgrade/reclaim", { mode: "status", name: "is there old-engine space to reclaim?" });
      await ctx.http("POST", "/api/upgrade/reclaim", { body: {}, mode: "status", name: "reclaim old-engine space when there is none" });
      await ctx.rpc("server:update-check", [], { mode: "status", name: "server:update-check (asks the release feed: only the status is stable)" });
      await ctx.rpc("server:changelog", [], { mode: "schema", name: "server:changelog" });
      await ctx.rpc("server:cli-update", [{ cliId: "no-such-cli" }], { name: "server:cli-update (unknown target)" });
      await ctx.rpc("plugins:registry", [], { mode: "schema" });
      await ctx.http("GET", "/api/plugins/registry", { mode: "schema" });
    },
  },
  {
    id: "pairing-reset",
    area: "pairing",
    title: "unpair the whole box: DELETE /auth/revoke without a device id rotates the identity; every old token is dead (RUNS LAST)",
    surfaces: ["http:DELETE /auth/revoke"],
    resetsBox: true,
    async run(ctx) {
      const minted = await ctx.rpc("auth:pair", [], { name: "mint a pairing code", mode: "schema" });
      const claim = await ctx.http("POST", "/auth/claim", { auth: false, body: { pairing_code: minted.result.pairingCode, name: "contract-tablet" }, name: "claim it as a device", mode: "schema" });
      ctx.expect(claim.status === 200, "the device claims the code");
      ctx.alias("hex32", claim.body.box_token, "tablet-token");
      const asTablet = { headers: { authorization: `Bearer ${claim.body.box_token}` }, auth: false };
      const bad = await ctx.http("DELETE", "/auth/revoke", { auth: false, headers: { authorization: "Bearer not-a-token" }, name: "revoke with a malformed token", mode: "exact" });
      ctx.expect(bad.status === 400, `a malformed token is 400, got ${bad.status}`);
      const none = await ctx.http("DELETE", "/auth/revoke", { auth: false, name: "revoke with no token", mode: "exact" });
      ctx.expect(none.status === 401, `no token is 401, got ${none.status}`);
      const reset = await ctx.http("DELETE", "/auth/revoke", { ...asTablet, name: "unpair: the whole box is reset", mode: "schema" });
      ctx.expect(reset.status === 200 && reset.body?.reset === true, `an unpair without a device id resets the box, got ${reset.status} ${JSON.stringify(reset.body)}`);
      const old = await ctx.http("GET", "/auth/devices", { name: "the old primary token no longer works", mode: "status" });
      ctx.expect(old.status === 401, `the old primary token is refused, got ${old.status}`);
      const gone = await ctx.http("GET", "/auth/devices", { ...asTablet, name: "nor does the device's", mode: "status" });
      ctx.expect(gone.status === 401, `the device token is refused, got ${gone.status}`);
    },
  },
];
