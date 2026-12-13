import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesOf, tokensOf, instructionFiles, buildReport, withPart, summarizeReports, MAX_SOURCES } from "./contextReport.mjs";

async function tree() {
  const root = await mkdtemp(join(tmpdir(), "ctxreport-"));
  const home = join(root, "home");
  const project = join(home, "projects", "app");
  const nested = join(project, "src");
  const cfg = join(home, ".config", "opencode");
  await mkdir(nested, { recursive: true });
  await mkdir(cfg, { recursive: true });
  return { root, home, project, nested, cfg };
}

test("bytesOf counts UTF-8 bytes, tokensOf is bytes / 4 rounded up", () => {
  assert.equal(bytesOf("abc"), 3);
  assert.equal(bytesOf("é"), 2);
  assert.equal(bytesOf(null), 0);
  assert.equal(tokensOf(0), 0);
  assert.equal(tokensOf(1), 1);
  assert.equal(tokensOf(9), 3);
});

test("instructionFiles: the folder's AGENTS.md, the ones above it up to home, and the global one — with sizes", async () => {
  const t = await tree();
  try {
    await writeFile(join(t.project, "AGENTS.md"), "x".repeat(100));
    await writeFile(join(t.nested, "AGENTS.md"), "y".repeat(10)); // the folder itself
    await writeFile(join(t.home, "AGENTS.md"), "h".repeat(7)); // home is included
    await writeFile(join(t.root, "AGENTS.md"), "above home: never read"); // above home is not
    await writeFile(join(t.cfg, "AGENTS.md"), "g".repeat(50));
    const files = await instructionFiles({ directory: t.nested, home: t.home, configDir: t.cfg });
    assert.deepEqual(
      files.map((f) => [f.kind, f.name, f.bytes]),
      [
        ["global-agents-md", join(t.cfg, "AGENTS.md"), 50],
        ["agents-md", join(t.nested, "AGENTS.md"), 10],
        ["agents-md", join(t.project, "AGENTS.md"), 100],
        ["agents-md", join(t.home, "AGENTS.md"), 7],
      ],
    );
  } finally {
    await rm(t.root, { recursive: true, force: true });
  }
});

test("instructionFiles: a folder outside home walks to the root of the filesystem and finds nothing it doesn't have", async () => {
  const t = await tree();
  try {
    const outside = join(t.root, "elsewhere", "clone");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "AGENTS.md"), "abc");
    const files = await instructionFiles({ directory: outside, home: t.home, configDir: t.cfg });
    assert.deepEqual(files.map((f) => [f.kind, f.bytes]), [["agents-md", 3]]);
  } finally {
    await rm(t.root, { recursive: true, force: true });
  }
});

test("instructionFiles: CLAUDE.md is used only when no AGENTS.md exists at all; a missing or unreadable file is skipped", async () => {
  const t = await tree();
  try {
    await writeFile(join(t.project, "CLAUDE.md"), "12345");
    let files = await instructionFiles({ directory: t.nested, home: t.home, configDir: t.cfg });
    assert.deepEqual(files.map((f) => [f.kind, f.bytes]), [["agents-md", 5]]);
    await writeFile(join(t.project, "AGENTS.md"), "12");
    files = await instructionFiles({ directory: t.nested, home: t.home, configDir: t.cfg });
    assert.deepEqual(files.map((f) => f.bytes), [2], "AGENTS.md wins over CLAUDE.md");
    // a stat that throws for one path is skipped, not fatal
    files = await instructionFiles({
      directory: t.nested,
      home: t.home,
      configDir: t.cfg,
      stat: async (p) => {
        if (p.endsWith(join("app", "AGENTS.md"))) throw Object.assign(new Error("denied"), { code: "EACCES" });
        throw Object.assign(new Error("nope"), { code: "ENOENT" });
      },
    });
    assert.deepEqual(files, []);
  } finally {
    await rm(t.root, { recursive: true, force: true });
  }
});

test("instructionFiles: no folder → only the global file; a global file equal to a chain file is counted once", async () => {
  const t = await tree();
  try {
    await writeFile(join(t.cfg, "AGENTS.md"), "g");
    assert.deepEqual((await instructionFiles({ directory: "", home: t.home, configDir: t.cfg })).map((f) => f.kind), ["global-agents-md"]);
    // the folder IS the config dir
    const files = await instructionFiles({ directory: t.cfg, home: t.home, configDir: t.cfg });
    assert.equal(files.filter((f) => f.name === join(t.cfg, "AGENTS.md")).length, 1);
  } finally {
    await rm(t.root, { recursive: true, force: true });
  }
});

test("buildReport: totals, token estimate, zero-size parts dropped, sources keep their order", () => {
  const r = buildReport({
    now: 1234,
    files: [{ kind: "agents-md", name: "/p/AGENTS.md", bytes: 400 }],
    parts: [
      { kind: "seat-brief", bytes: 0 },
      { kind: "learned-preferences", bytes: 40 },
      { kind: "job-boilerplate", bytes: 60 },
      { kind: "bad", bytes: -3 },
      { kind: "", bytes: 9 },
      null,
    ],
  });
  assert.deepEqual(r, {
    v: 1,
    at: 1234,
    bytes: 500,
    tokens: 125,
    sources: [
      { kind: "agents-md", name: "/p/AGENTS.md", bytes: 400 },
      { kind: "learned-preferences", bytes: 40 },
      { kind: "job-boilerplate", bytes: 60 },
    ],
  });
});

test("buildReport: bounded — past MAX_SOURCES the smallest are folded into one 'other' source and the total stays exact", () => {
  const parts = Array.from({ length: MAX_SOURCES + 10 }, (_, i) => ({ kind: `k${i}`, bytes: i + 1 }));
  const r = buildReport({ parts, now: 1 });
  assert.equal(r.sources.length, MAX_SOURCES);
  assert.equal(r.bytes, parts.reduce((n, p) => n + p.bytes, 0));
  assert.equal(r.sources.at(-1).kind, "other");
  assert.equal(r.sources.reduce((n, s) => n + s.bytes, 0), r.bytes);
});

test("withPart: adds a source, replaces the same kind+name, recomputes the totals; never mutates; null stays null-safe", () => {
  const base = buildReport({ parts: [{ kind: "request", bytes: 100 }], now: 5 });
  const a = withPart(base, { kind: "knowledge-briefing", bytes: 800 });
  assert.equal(a.bytes, 900);
  assert.equal(base.bytes, 100, "the original is untouched");
  const b = withPart(a, { kind: "knowledge-briefing", bytes: 600 });
  assert.equal(b.bytes, 700);
  assert.equal(b.sources.filter((s) => s.kind === "knowledge-briefing").length, 1);
  assert.equal(withPart(b, { kind: "x", bytes: 0 }), b, "a zero part changes nothing");
  assert.equal(withPart(null, { kind: "knowledge-briefing", bytes: 8 }).bytes, 8);
});

test("summarizeReports: per-kind totals over a set of records, rows per record, records without a report counted apart", () => {
  const mk = (id, parts) => ({ id, contextReport: buildReport({ parts, now: 1 }) });
  const out = summarizeReports([
    mk("a", [{ kind: "agents-md", name: "/x", bytes: 300 }, { kind: "request", bytes: 100 }]),
    mk("b", [{ kind: "agents-md", name: "/x", bytes: 500 }]),
    { id: "c" },
  ]);
  assert.equal(out.withReport, 2);
  assert.equal(out.without, 1);
  assert.equal(out.bytes.total, 900);
  assert.equal(out.bytes.mean, 450);
  assert.equal(out.bytes.max, 500);
  assert.deepEqual(out.byKind["agents-md"], { bytes: 800, tasks: 2 });
  assert.deepEqual(out.byKind.request, { bytes: 100, tasks: 1 });
  assert.deepEqual(out.rows.map((r) => [r.id, r.bytes, r.tokens]), [["a", 400, 100], ["b", 500, 125]]);
});
