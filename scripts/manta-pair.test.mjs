// manta-pair.test.mjs — the `manta pair` CLI against a stand-in manta-server (BET #77).
// It must read the box token from ~/.manta/auth.json and send it with the mint, because the server refuses a mint
// without it. HOME points at a throwaway dir, so the real ~/.manta is never read or written.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "manta-pair.mjs");
const BOX_ID = "0123456789abcdef0123456789abcdef";
const BOX_TOKEN = "fedcba9876543210fedcba9876543210";
const OWNER_ONLY = "Pairing codes can only be minted by the box owner's `manta pair` command.";

// A server that behaves like POST /auth/pair: mints only when the box token is presented.
function startServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== `Bearer ${BOX_TOKEN}`) {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: OWNER_ONLY }));
      return;
    }
    res.end(JSON.stringify({ pairing_code: "123456", box_id: BOX_ID, expiresAt: 1_900_000_000_000 }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port })));
}

function runCli({ home, port, args = [] }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: { PATH: process.env.PATH, HOME: home, MANTA_MOBILE_PORT: String(port) },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function withBox({ writeAuth = true }, fn) {
  const home = mkdtempSync(join(tmpdir(), "manta-pair-test-"));
  const { server, seen, port } = await startServer();
  try {
    if (writeAuth) {
      mkdirSync(join(home, ".manta"), { recursive: true });
      writeFileSync(join(home, ".manta", "auth.json"), JSON.stringify({ box_id: BOX_ID, box_token: BOX_TOKEN, created_at: 0 }));
    }
    await fn({ home, port, seen });
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

test("manta pair sends the box token from auth.json with the mint and prints the code", async () => {
  await withBox({}, async ({ home, port, seen }) => {
    const r = await runCli({ home, port, args: ["--json"] });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).pairing_code, "123456");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, "POST");
    assert.equal(seen[0].url, "/auth/pair");
    assert.equal(seen[0].headers["x-manta-pair"], "1");
    assert.equal(seen[0].headers.authorization, `Bearer ${BOX_TOKEN}`);
  });
});

test("manta pair without a box identity on disk fails loudly and sends nothing", async () => {
  await withBox({ writeAuth: false }, async ({ home, port, seen }) => {
    const r = await runCli({ home, port });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /auth\.json/);
    assert.equal(seen.length, 0, "no token to send → no request");
  });
});

test("manta pair shows the server's reason when it refuses the mint (403)", async () => {
  await withBox({}, async ({ home, port }) => {
    // an auth.json whose token the server doesn't know (e.g. the box identity was reset)
    writeFileSync(join(home, ".manta", "auth.json"), JSON.stringify({ box_id: BOX_ID, box_token: BOX_ID, created_at: 0 }));
    const r = await runCli({ home, port });
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes(OWNER_ONLY), r.stderr);
  });
});
