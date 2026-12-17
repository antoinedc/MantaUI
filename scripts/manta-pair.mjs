#!/usr/bin/env node
// manta-pair.mjs — the `manta pair` CLI.
//
// Mints a fresh pairing code by hitting the LOOPBACK-only endpoint
// POST http://127.0.0.1:8787/auth/pair (header X-Manta-Pair: 1) and pretty-printing the
// {pairing_code, box_id, expiresAt} response. Re-runnable any time: each call
// supersedes the previous code (auth.mjs keeps a single active code).
//
// It is the ONLY intended caller of /auth/pair — the route is loopback-gated in
// src/server/index.mjs (rejects any request carrying proxy forwarding headers) AND
// takes the box token, which this command reads from ~/.manta/auth.json (BET #77).
// So it must run ON the box: from a laptop, `ssh <box> manta pair`. Minting through
// an SSH -L forward with curl no longer works (curl has no token).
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
import { resolveConfig, formatPairingOutput } from "./install-lib.mjs";
import { loadAuth } from "../src/server/auth.mjs";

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

  // The server only mints for the box owner: this command reads the box token from auth.json (a file only the box user
  // can read) and presents it. A process that hasn't read that file can't mint.
  const auth = loadAuth(cfg.authFile);
  if (!auth) {
    fail(
      `Could not read the box identity at ${cfg.authFile}\n` +
        "  Run `manta pair` on the box, as the user that runs manta-server\n" +
        "  (from your laptop: `ssh <box> manta pair`).",
    );
    return;
  }

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "X-Manta-Pair": "1", Authorization: `Bearer ${auth.box_token}` },
    });
    // a server from before the POST form (mid-update, before its restart) only answers GET: ask it the old way once
    if (res.status === 404 || res.status === 405) res = await fetch(url, { method: "GET" });
  } catch (e) {
    fail(
      `Could not reach manta-server at ${url}\n` +
        `  Is it running?  systemctl --user status manta-server\n` +
        `  (${e?.message ?? e})`,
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
