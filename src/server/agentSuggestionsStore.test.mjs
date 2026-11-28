// The two files behind the agent suggestions (`~/.manta/agents/.suggestions.json`, `.suggestion-suppressions.json`) on a REAL folder:
// a file that was never written is a first use (`null`); one that exists but can't be trusted (cut short, unreadable) is DAMAGED — it throws,
// the bad bytes are kept aside as `<file>.corrupt-<ms>`, and nothing is ever written over it. Reading a damaged "Don't ask again" file as an
// empty one would offer every dismissed kind again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuggestionStore } from "./agentSuggestions.mjs";

async function folder() {
  const dir = await mkdtemp(join(tmpdir(), "suggestion-store-"));
  return { dir, path: join(dir, ".suggestion-suppressions.json"), cleanup: () => rm(dir, { recursive: true, force: true }) };
}
const asides = async (dir) => (await readdir(dir)).filter((n) => n.includes(".corrupt-"));

test("a file that was never written loads as null (a first use), and saving then loading round-trips", async () => {
  const f = await folder();
  try {
    const store = createSuggestionStore({ path: f.path });
    assert.equal(await store.load(), null);
    await store.save({ version: 1, entries: [{ id: "s_1", key: "write release note" }] });
    assert.deepEqual(await store.load(), { version: 1, entries: [{ id: "s_1", key: "write release note" }] });
  } finally {
    await f.cleanup();
  }
});

test("a truncated file throws (never reads as empty), is kept aside byte for byte as .corrupt-<ms>, and is left in place", async () => {
  const f = await folder();
  try {
    const bytes = '{"version":1,"entries":[{"id":"s_1","key":"write rel';
    await writeFile(f.path, bytes);
    const store = createSuggestionStore({ path: f.path, now: () => 1795900000000 });
    await assert.rejects(store.load(), (e) => e.code === "STORE_DAMAGED" && !/\/tmp|suggestion-store/.test(e.message));
    const kept = await asides(f.dir);
    assert.deepEqual(kept, [".suggestion-suppressions.json.corrupt-1795900000000"]);
    assert.equal(await readFile(join(f.dir, kept[0]), "utf-8"), bytes);
    assert.equal(await readFile(f.path, "utf-8"), bytes, "the original is untouched");
    await assert.rejects(store.load(), (e) => e.code === "STORE_DAMAGED");
    assert.equal((await asides(f.dir)).length, 1, "kept aside once, not on every read");
  } finally {
    await f.cleanup();
  }
});

test("an empty or non-JSON file is damaged, not first use", async () => {
  for (const content of ["", "not json", "\u0000\u0000\u0000"]) {
    const f = await folder();
    try {
      await writeFile(f.path, content);
      await assert.rejects(createSuggestionStore({ path: f.path }).load(), (e) => e.code === "STORE_DAMAGED", JSON.stringify(content));
    } finally {
      await f.cleanup();
    }
  }
});

test("a file that can't be read at all (a folder in its place) is damaged, and nothing is touched", async () => {
  const f = await folder();
  try {
    await mkdir(f.path);
    await writeFile(join(f.path, "keep.txt"), "x");
    const store = createSuggestionStore({ path: f.path });
    await assert.rejects(store.load(), (e) => e.code === "STORE_DAMAGED");
    assert.equal(await readFile(join(f.path, "keep.txt"), "utf-8"), "x");
    await assert.rejects(store.save({ version: 1, entries: [] }), (e) => e.code === "STORE_DAMAGED");
  } finally {
    await f.cleanup();
  }
});

test("a file without read permission is damaged (skipped when running as root, which can read anything)", { skip: process.getuid?.() === 0 }, async () => {
  const f = await folder();
  try {
    await writeFile(f.path, '{"version":1,"entries":[]}');
    await chmod(f.path, 0o000);
    await assert.rejects(createSuggestionStore({ path: f.path }).load(), (e) => e.code === "STORE_DAMAGED");
    await chmod(f.path, 0o600);
    assert.equal(await readFile(f.path, "utf-8"), '{"version":1,"entries":[]}');
  } finally {
    await chmod(f.path, 0o600).catch(() => {});
    await f.cleanup();
  }
});

test("saving over a file that was found damaged is refused until it reads fine again; the bytes never change", async () => {
  const f = await folder();
  try {
    const bytes = '{"version":1,"entr';
    await writeFile(f.path, bytes);
    const store = createSuggestionStore({ path: f.path });
    await assert.rejects(store.load(), (e) => e.code === "STORE_DAMAGED");
    await assert.rejects(store.save({ version: 1, entries: [] }), (e) => e.code === "STORE_DAMAGED");
    assert.equal(await readFile(f.path, "utf-8"), bytes);
    await writeFile(f.path, '{"version":1,"entries":[]}'); // repaired by hand
    assert.deepEqual(await store.load(), { version: 1, entries: [] });
    await store.save({ version: 1, entries: [{ id: "s_2" }] });
    assert.deepEqual(await store.load(), { version: 1, entries: [{ id: "s_2" }] });
  } finally {
    await f.cleanup();
  }
});
