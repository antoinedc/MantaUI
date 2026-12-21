#!/usr/bin/env node
// manta-pair.mjs — the `manta pair` CLI.
//
// Mints a fresh pairing code by hitting the LOOPBACK-only endpoint
// POST http://127.0.0.1:8787/auth/pair (header X-Manta-Pair: 1) and pretty-printing the
// {pairing_code, box_id, expiresAt} response. Re-runnable any time: each call
// supersedes the previous code (auth.mjs keeps a single active code).
//
// It is the ONLY intended caller of /auth/pair — the route is loopback-gated in
// src/server/index.mjs (rejects any request carrying proxy forwarding headers) and
// needs the box token, which this reads from ~/.manta/auth.json. So it must run ON
// the box, as the box's user (from another machine: `ssh <box> '~/.local/bin/manta pair'`;
// quote it so the remote shell expands the ~, and a non-login ssh command has no ~/.local/bin on its PATH).
//
// Install paths (see package.json + install.sh):
//   * `npm run pair`            (from the repo)
//   * `manta pair`                (via ~/.local/bin/manta shim the installer drops)
//
// Exit codes: 0 on success, 1 on any failure (server down, non-2xx, 403 because
// the request wasn't local). Keep the logic thin — all formatting lives in the
// tested install-lib.mjs.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveConfig, formatPairingOutput, readBoxIdentity } from "./install-lib.mjs";

// BET-267: the install writes `~/.manta/ingress.json` so `manta pair` (which
// does NOT receive env vars from the install) can pick the right base URL for
// the connect block. A missing file or unparseable JSON falls back to "public"
// — the legacy default; the pair-page URL points at <boxId>.boxes.mantaui.com
// and the manta:// deep-link is preserved. This is intentionally permissive
// because the only thing the file controls is the printed URL; it never
// affects what the server actually serves.
function readIngressServerUrl(authDir) {
  try {
    const raw = readFileSync(join(authDir, "ingress.json"), "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed?.mode === "tailscale" && typeof parsed.serverUrl === "string" && parsed.serverUrl !== "") {
      return parsed.serverUrl;
    }
  } catch {
    // missing file / unparseable JSON — fall through to the public default.
  }
  return undefined;
}

async function main() {
  const cfg = resolveConfig();
  const url = `http://127.0.0.1:${cfg.port}/auth/pair`;

  // The server only mints for a caller that holds the box token, so a process that merely runs on the box can't. Reading
  // the 0600 file is what proves this is the box's own user.
  const identity = readBoxIdentity(cfg.authFile);
  if (!identity) {
    fail(
      `Could not read the box token from ${cfg.authFile}\n` +
        "  Run `manta pair` on the box, as the user that runs manta-server (the file is missing, unreadable or invalid).",
    );
    return;
  }
  const headers = { "X-Manta-Pair": "1", Authorization: `Bearer ${identity.box_token}` };

  let res;
  try {
    res = await fetch(url, { method: "POST", headers });
    // a server from before the POST form (mid-update, before its restart) only answers GET: ask it the old way once
    if (res.status === 404 || res.status === 405) res = await fetch(url, { method: "GET", headers: { Authorization: headers.Authorization } });
  } catch (e) {
    fail(
      `Could not reach manta-server at ${url}\n` +
        `  Is it running?  systemctl --user status manta-server\n` +
        `  (${e?.message ?? e})`,
    );
    return;
  }

  if (res.status === 403) {
    fail(
      "manta-server refused to mint a pairing code: this command must run ON the box.\n" +
        "  Pairing codes are loopback-only. Run `manta pair` directly on the server\n" +
        "  (from another machine: `ssh <box> '~/.local/bin/manta pair'`).",
    );
    return;
  }

  if (res.status === 401) {
    fail(
      "manta-server did not accept the box token read from " + cfg.authFile + ".\n" +
        "  The running server may hold a different identity (the box was reset or the file changed).\n" +
        "  Restart it (systemctl --user restart manta-server) and run `manta pair` again.",
    );
    return;
  }

  if (!res.ok) {
    let detail = "";
    try {
      const body = await res.json();
      if (body?.error) detail = `: ${body.error}`;
    } catch {
      /* non-JSON body — ignore */
    }
    fail(`manta-server returned HTTP ${res.status}${detail}`);
    return;
  }

  let data;
  try {
    data = await res.json();
  } catch (e) {
    fail(`manta-server returned an unparseable response (${e?.message ?? e})`);
    return;
  }

  // BET-989: `--json` writes the machine-readable sidecar the desktop install
  // auto-claim reads (single writer of ~/.manta/pairing.json). No human block,
  // no formatPairingOutput. JSON.stringify drops `undefined` keys, so a missing
  // ingress serverUrl simply doesn't appear — the desktop derives the public
  // hostname from the box_id.
  if (process.argv[2] === "--json") {
    process.stdout.write(
      JSON.stringify({
        pairing_code: data?.pairing_code,
        box_id: data?.box_id,
        expiresAt: data?.expiresAt,
        serverUrl: readIngressServerUrl(cfg.authDir),
      }),
    );
    return;
  }

  try {
    // BET-386: scheme comes from cfg.urlScheme (MANTA_CHANNEL, resolved by
    // resolveConfig()) so a staging/dev box prints its own channel's pair
    // link rather than always `manta://`.
    const block = formatPairingOutput(
      {
        pairing_code: data?.pairing_code,
        box_id: data?.box_id,
        expiresAt: data?.expiresAt,
        serverUrl: readIngressServerUrl(cfg.authDir),
      },
      { scheme: cfg.urlScheme },
    );
    process.stdout.write(block + "\n");
  } catch (e) {
    fail(`unexpected pairing response from manta-server (${e?.message ?? e})`);
  }
}

function fail(msg) {
  process.stderr.write(`manta pair: ${msg}\n`);
  process.exitCode = 1;
}

main();
