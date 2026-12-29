import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createSecretScanner } from "../../server/knowledge/secretScan.mjs";
import { createSqliteStore } from "../store/sqliteStore.mjs";
import { PACK_ROOTS, buildPack } from "./packs.mjs";

const STORED = "marker-secret-value-93b1";
function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "manta-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  return { dir, put };
}

test("a pack holds the agent's folder, the project's brief and the global instructions, and nothing else: the shared skills travel apart", async (t) => {
  const { dir, put } = home(t);
  for (const p of [".manta/agents/dev/agent.md", ".manta/agents/dev/skills/testing/SKILL.md", ".manta/agents/dev/seats/proj-1.md", ".config/opencode/AGENTS.md", ".manta/agents/dev/skills/b/SKILL.md"]) put(p, `text of ${p}`);
  for (const p of [".config/opencode/skills/a/SKILL.md", ".agents/skills/a/SKILL.md", ".claude/skills/a/SKILL.md", ".manta/agents/dev/seats/other.md", ".manta/agents/dev/home/report.md", ".manta/agents/dev/.chat.json", ".manta/agents/other/agent.md", ".manta/auth.json", ".config/opencode/opencode.jsonc", ".manta/agents/dev/skills/b/.env", ".manta/agents/dev/skills/b/node_modules/x.js", ".ssh/id_ed25519"]) put(p, "not for a machine");
  const store = createSqliteStore(":memory:");
  const { pack, skipped } = await buildPack({ home: dir, agent: "dev", seat: "proj-1.md", store, scanner: createSecretScanner({ secretValues: () => [] }) });
  assert.deepEqual(pack.map((f) => f.path).sort(), [".manta/agents/dev/skills/b/SKILL.md", ".config/opencode/AGENTS.md", ".manta/agents/dev/agent.md", ".manta/agents/dev/seats/proj-1.md", ".manta/agents/dev/skills/testing/SKILL.md"].sort());
  assert.deepEqual(skipped, []);
  for (const f of pack) {
    assert.ok(PACK_ROOTS.some((r) => f.path.startsWith(`${r}/`)));
    const data = store.getBlob(f.sha256);
    assert.equal(data.toString(), `text of ${f.path}`);
    assert.equal(f.bytes, data.length);
    assert.equal(f.sha256, createHash("sha256").update(data).digest("hex"));
  }
  store.close();
});

test("a file with a secret is left out and its name logged, never the secret", async (t) => {
  const { dir, put } = home(t);
  put(".manta/agents/dev/agent.md", "fine");
  put(".manta/agents/dev/skills/a/SKILL.md", `use ${STORED} here`);
  put(".manta/agents/dev/skills/b/SKILL.md", `token ghp_${"a1B2".repeat(9)}`);
  const store = createSqliteStore(":memory:");
  const logs = [];
  const { pack, skipped } = await buildPack({ home: dir, agent: "dev", store, scanner: createSecretScanner({ secretValues: () => [STORED] }), log: (_l, m) => logs.push(m) });
  assert.deepEqual(pack.map((f) => f.path), [".manta/agents/dev/agent.md"]);
  assert.deepEqual(skipped.map((s) => s.path), [".manta/agents/dev/skills/a/SKILL.md", ".manta/agents/dev/skills/b/SKILL.md"]);
  assert.match(logs.join("\n"), /dev\/skills\/a\/SKILL\.md/);
  assert.ok(!logs.join("\n").includes(STORED) && !logs.join("\n").includes("ghp_"));
  assert.ok(!JSON.stringify(store.dump()).includes(Buffer.from(STORED).toString("base64")));
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM blob").get().n, 1);
  store.close();
});

test("a link out of the allowed folders is not followed, and oversized files are left out", async (t) => {
  const { dir, put } = home(t);
  put("private/notes.md", "private");
  put(".manta/agents/dev/skills/a/SKILL.md", "ok");
  put(".manta/agents/dev/skills/a/big.md", "x".repeat(2000));
  put(".manta/agents/dev/agent.md", "ok agent");
  symlinkSync(join(dir, "private"), join(dir, ".manta/agents/dev/skills/leak"));
  symlinkSync(join(dir, "private/notes.md"), join(dir, ".manta/agents/dev/skills/a/n.md"));
  symlinkSync(join(dir, ".manta/agents/dev/agent.md"), join(dir, ".manta/agents/dev/skills/a/inside.md"));
  const store = createSqliteStore(":memory:");
  const { pack, skipped } = await buildPack({ home: dir, agent: "dev", store, limits: { fileBytes: 1000, totalBytes: 10_000, files: 100, depth: 8 }, scanner: createSecretScanner({ secretValues: () => [] }) });
  assert.deepEqual(pack.map((f) => f.path).sort(), [".manta/agents/dev/skills/a/SKILL.md", ".manta/agents/dev/skills/a/inside.md", ".manta/agents/dev/agent.md"].sort());
  assert.deepEqual(skipped.map((s) => s.path).sort(), [".manta/agents/dev/skills/a/big.md", ".manta/agents/dev/skills/a/n.md", ".manta/agents/dev/skills/leak"]);
  store.close();
});

test("without a working scanner nothing is packed, and odd names are refused", async (t) => {
  const { dir, put } = home(t);
  put(".manta/agents/dev/agent.md", "fine");
  const store = createSqliteStore(":memory:");
  const broken = createSecretScanner({ secretValues: () => { throw new Error("unreadable"); } });
  await assert.rejects(buildPack({ home: dir, agent: "dev", store, scanner: broken }), /scanner can't run/);
  await assert.rejects(buildPack({ home: dir, agent: "../..", store }), /not an agent/);
  await assert.rejects(buildPack({ home: dir, agent: "dev", seat: "../x", store }), /not an agent or brief/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM blob").get().n, 0);
  store.close();
});

test("the agent's definition goes along as an agent file; one with a secret fails the whole pack", async (t) => {
  const { dir, put } = home(t);
  put(".manta/agents/dev/agent.md", "fine");
  const store = createSqliteStore(":memory:");
  const scanner = createSecretScanner({ secretValues: () => [STORED] });
  const { pack } = await buildPack({ home: dir, agent: "dev", definition: { name: "agent-dev", text: "---\n{}\n---\nYou are Dev." }, store, scanner });
  assert.equal(store.getBlob(pack.find((f) => f.path === ".config/opencode/agents/agent-dev.md").sha256).toString(), "---\n{}\n---\nYou are Dev.");
  await assert.rejects(buildPack({ home: dir, agent: "dev", definition: { name: "agent-dev", text: `use ${STORED}` }, store, scanner }), (e) => /definition of "agent-dev".*secret/.test(e.message) && !e.message.includes(STORED));
  await assert.rejects(buildPack({ home: dir, agent: "dev", definition: { name: "../x", text: "x" }, store, scanner }), /not an agent/);
  store.close();
});

test("the next pack reads and scans only what changed; a new secret has every file checked again", async (t) => {
  const { dir, put } = home(t);
  put(".manta/agents/dev/agent.md", "agent one");
  put(".manta/agents/dev/skills/a/SKILL.md", `skill ${STORED}`);
  let secrets = [];
  const real = createSecretScanner({ secretValues: () => secrets });
  let scans = 0;
  const scanner = { snapshot: () => { const s = real.snapshot(); return { ...s, scan: (text) => (scans++, s.scan(text)) }; } };
  const checked = new Map();
  const store = createSqliteStore(":memory:");
  t.after(() => store.close());
  const next = async () => {
    scans = 0;
    const { pack } = await buildPack({ home: dir, agent: "dev", store, scanner, checked });
    return [scans, pack.map((f) => store.getBlob(f.sha256).toString())];
  };
  assert.deepEqual(await next(), [2, ["agent one", `skill ${STORED}`]]);
  assert.deepEqual(await next(), [0, ["agent one", `skill ${STORED}`]]);
  put(".manta/agents/dev/agent.md", "agent two");
  assert.deepEqual(await next(), [1, ["agent two", `skill ${STORED}`]]);
  secrets = [STORED];
  assert.deepEqual(await next(), [2, ["agent two"]]);
  assert.deepEqual(await next(), [0, ["agent two"]]);
});

test("a route's config goes along and passes the real scanner; one holding a secret fails the whole pack", async (t) => {
  const { dir } = home(t);
  const blobs = new Map();
  const store = { tx: (fn) => fn(), putBlob: (sha, data) => blobs.set(sha, data) };
  const scanner = createSecretScanner({ secretValues: () => [STORED] });
  const settings = { baseURL: "https://api.example.com/v1", apiKey: "placeholder-replaced-at-the-edge" };
  const config = { providers: { acme: { package: "@opencode/ai/providers/openai-compatible", settings, models: { m1: { name: "M1", limit: { context: 200000, output: 8000 }, variants: [{ id: "high", settings: { reasoningEffort: "high" } }] } } } } };
  const { pack } = await buildPack({ home: dir, agent: "dev", config, store, scanner });
  const file = pack.find((f) => f.path === ".config/opencode/opencode.json");
  assert.deepEqual(JSON.parse(blobs.get(file.sha256)), config);
  await assert.rejects(buildPack({ home: dir, agent: "dev", config: { ...config, extra: STORED }, store, scanner }), (e) => /model's config is not sent/.test(e.message) && !e.message.includes(STORED));
});

test("what no longer fits is counted in one log line", async (t) => {
  const { dir, put } = home(t);
  for (const n of ["a", "b", "c"]) put(`.manta/agents/dev/skills/${n}/SKILL.md`, n);
  const store = createSqliteStore(":memory:");
  t.after(() => store.close());
  const logs = [];
  const { pack, skipped } = await buildPack({ home: dir, agent: "dev", store, limits: { fileBytes: 1000, totalBytes: 10_000, files: 1, depth: 8 }, scanner: createSecretScanner({ secretValues: () => [] }), log: (_l, m) => logs.push(m) });
  assert.deepEqual([pack.length, skipped.length, logs], [1, 2, ["pack: 2 files are left out (the pack is full)"]]);
});
