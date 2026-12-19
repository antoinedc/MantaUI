// `manta pair` sends the box token (#77): the route needs it, and the CLI reads it from the user's ~/.manta/auth.json.
// Runs the real CLI against a stub server on a throwaway HOME; never touches the live ~/.manta.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "manta-pair.mjs");
const BOX_ID = "0123456789abcdef0123456789abcdef";
const BOX_TOKEN = "fedcba9876543210fedcba9876543210";

async function withBox({ authJson, respond }, fn) {
  const home = mkdtempSync(join(tmpdir(), "manta-pair-test-"));
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method, headers: req.headers });
    respond(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    if (authJson !== undefined) {
      mkdirSync(join(home, ".manta"), { recursive: true });
      writeFileSync(join(home, ".manta", "auth.json"), authJson);
    }
    const run = await new Promise((resolve) => {
      const p = spawn(process.execPath, [CLI, ...(fn.args ?? [])], {
        env: { ...process.env, HOME: home, MANTA_MOBILE_PORT: String(server.address().port) },
      });
      let stdout = "", stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    return { ...run, seen };
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const goodAuth = JSON.stringify({ box_id: BOX_ID, box_token: BOX_TOKEN, created_at: 1 });
const mint = (req, res) => {
  const ok = req.headers.authorization === `Bearer ${BOX_TOKEN}`;
  res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
  res.end(JSON.stringify(ok ? { pairing_code: "123456", box_id: BOX_ID, expiresAt: 1 } : { error: "no token" }));
};

test("manta pair sends the box token from auth.json with the mint request", async () => {
  const r = await withBox({ authJson: goodAuth, respond: mint }, Object.assign(() => {}, { args: ["--json"] }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).pairing_code, "123456");
  assert.equal(r.seen[0].method, "POST");
  assert.equal(r.seen[0].headers["x-manta-pair"], "1");
  assert.equal(r.seen[0].headers.authorization, `Bearer ${BOX_TOKEN}`);
});

test("manta pair fails loudly, without calling the server, when it can't read the box token", async () => {
  for (const authJson of [undefined, "{not json", JSON.stringify({ box_id: BOX_ID })]) {
    const r = await withBox({ authJson, respond: mint }, () => {});
    assert.equal(r.code, 1);
    assert.match(r.stderr, /box token/);
    assert.equal(r.seen.length, 0);
  }
});

test("manta pair says what to do when the server rejects the token (401)", async () => {
  const other = JSON.stringify({ box_id: BOX_ID, box_token: "a".repeat(32) });
  const r = await withBox({ authJson: other, respond: mint }, () => {});
  assert.equal(r.code, 1);
  assert.match(r.stderr, /did not accept the box token/);
});

test("manta pair's hint for a request that isn't local names an ssh command that works on a stock box", async () => {
  const refuse = (_req, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not local" }));
  };
  const r = await withBox({ authJson: goodAuth, respond: refuse }, () => {});
  assert.equal(r.code, 1);
  // quoted so the remote shell expands the ~; a non-login ssh command has no ~/.local/bin on its PATH
  assert.ok(r.stderr.includes("ssh <box> '~/.local/bin/manta pair'"), r.stderr);
});
