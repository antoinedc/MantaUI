// The handoff store (spec 2026-12-26-handoff-cheap-saves.md, section 3): the one rule is that a record leaves
// handoffs.json only once its own file is flushed to disk and identical to bytes that already landed in a save.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandoffFiles, createHandoffStore } from "./store.mjs";
import { memoryFiles } from "./memoryFiles.mjs";
import { emptyState } from "./state.mjs";

const ID = (n) => `hof_${String(n).padStart(20, "0")}`;
const record = (n, extra = {}) => ({ id: ID(n), fromSessionId: `ses_${n}`, state: "ready", text: `text ${n}`, createdAt: n, updatedAt: n, internal: { body: `body ${n}` }, ...extra });
const stateWith = (records, extra = {}) => ({ ...emptyState(), records: Object.fromEntries(records.map((r) => [r.id, r])), ...extra });

function setup(files = memoryFiles()) {
  const warnings = [];
  const open_ = () => createHandoffStore({ files, warn: (...a) => warnings.push(a.join(" ")) });
  const store = open_();
  const save = async (state) => {
    await store.write(store.snapshot(state));
    await store.idle();
  };
  const reload = () => open_().load();
  const mainIds = () => Object.keys(JSON.parse(files.main).records).sort();
  return { files, store, save, reload, mainIds, warnings, open: open_ };
}

test("a finished record leaves the main file on the next save, once its own file holds it", async () => {
  const { files, save, reload, mainIds } = setup();
  const state = stateWith([record(1)], { links: { ses_1: { branches: [] } } });
  await save(state);
  assert.deepEqual(mainIds(), [ID(1)], "the first save carries it whole");
  assert.deepEqual(JSON.parse(files.records.get(ID(1))), record(1));
  await save(state);
  assert.deepEqual(mainIds(), []);
  assert.deepEqual(reload(), state);
});

test("the record file is given the very bytes that landed in the main file", async () => {
  const { files, save } = setup();
  await save(stateWith([record(1)]));
  assert.ok(files.main.includes(files.records.get(ID(1))));
});

test("unfinished records and unconsumed continuations stay in the main file", async () => {
  const { files, save, mainIds } = setup();
  const state = stateWith(
    [
      record(1, { state: "requested" }),
      record(2, { state: "generating" }),
      record(3, { state: "starting" }),
      record(4, { state: "committed", successorId: "ses_s4" }),
      record(5, { state: "committed", successorId: "ses_s5" }),
      record(6, { internal: { writing: true } }), // a press between its written text and its start: a restart takes it up
    ],
    { continuations: { ses_s4: { recordId: ID(4), preamble: "p" }, ses_s5: { recordId: ID(5), send: { confirmed: false, text: "t" } } } },
  );
  await save(state);
  await save(state);
  assert.deepEqual(mainIds(), [1, 2, 3, 4, 5, 6].map(ID));
  assert.equal(files.records.size, 0);
});

for (const [what, change] of [
  ["its state", (r) => (r.state = "dismissed")],
  ["a small field nobody announced", (r) => (r.internal.cancelled = true)],
  ["its text", (r) => (r.text = "other")],
  ["its draft body", (r) => (r.internal.body = "other")],
  ["its edited text", (r) => (r.internal.textOverride = "edited")],
]) {
  test(`a filed record that changes (${what}) is carried whole again, then filed again`, async () => {
    const { files, save, reload, mainIds } = setup();
    const state = stateWith([record(1), record(2)]);
    await save(state);
    change(state.records[ID(1)]);
    await save(state);
    assert.deepEqual(mainIds(), [ID(1)], "only the changed one is carried");
    assert.deepEqual(reload(), state);
    await save(state);
    assert.deepEqual(mainIds(), []);
    assert.deepEqual(reload(), state);
    assert.deepEqual(JSON.parse(files.records.get(ID(1))), state.records[ID(1)]);
  });
}

test("changed while its file is being written, twice: every landed state reloads exactly", async () => {
  const files = memoryFiles();
  const { store, reload, mainIds } = setup(files);
  const state = stateWith([record(1)]);
  const gate = files.holdRecordWrites();
  await store.write(store.snapshot(state));
  await gate.reached;
  for (const text of ["second", "third"]) {
    state.records[ID(1)].text = text;
    await store.write(store.snapshot(state));
    assert.deepEqual(mainIds(), [ID(1)], "not filed yet: carried");
    assert.deepEqual(reload(), state);
  }
  gate.open();
  await store.idle();
  assert.deepEqual(reload(), state);
  await store.write(store.snapshot(state));
  assert.deepEqual(mainIds(), [], "the last version was filed");
  assert.deepEqual(reload(), state);
});

test("a change back to the filed version while a newer file is waiting can't be overtaken", async () => {
  const files = memoryFiles();
  const { store, reload } = setup(files);
  const state = stateWith([record(1)]);
  await store.write(store.snapshot(state));
  await store.idle();
  const gate = files.holdRecordWrites();
  state.records[ID(1)].text = "second";
  await store.write(store.snapshot(state));
  await gate.reached;
  state.records[ID(1)].text = "text 1";
  await store.write(store.snapshot(state));
  assert.deepEqual(reload(), state);
  gate.open();
  await store.idle();
  assert.deepEqual(reload(), state);
});

test("a version overtaken while it was being filed is not taken as filed", async () => {
  const files = memoryFiles();
  const { store, reload } = setup(files);
  const state = stateWith([record(1)]);
  const first = files.holdRecordWrites();
  await store.write(store.snapshot(state));
  await first.reached;
  state.records[ID(1)].text = "second";
  await store.write(store.snapshot(state));
  const second = files.holdRecordWrites();
  first.open();
  await second.reached;
  state.records[ID(1)].text = "text 1"; // back to the version whose file has just landed, with "second" about to replace it
  await store.write(store.snapshot(state));
  second.open();
  await store.idle();
  assert.deepEqual(reload(), state);
});

test("a disk that refuses record files: the records stay in the main file, one warning, tried again later", async () => {
  const { files, save, reload, mainIds, warnings } = setup();
  const state = stateWith([record(1), record(2)]);
  files.refuseRecords = true;
  await save(state);
  await save(state);
  assert.deepEqual(mainIds(), [ID(1), ID(2)]);
  assert.equal(warnings.length, 1);
  assert.deepEqual(reload(), state);
  files.refuseRecords = false;
  await save(state);
  await save(state);
  assert.deepEqual(mainIds(), []);
  assert.deepEqual(reload(), state);
});

test("a folder that can't be flushed: nothing leaves the main file", async () => {
  const { files, save, mainIds, warnings } = setup();
  files.refuseSync = true;
  const state = stateWith([record(1)]);
  await save(state);
  await save(state);
  assert.deepEqual(mainIds(), [ID(1)]);
  assert.equal(warnings.length, 1);
});

test("a damaged record file is skipped with a warning and never deleted", async () => {
  const { files, save, reload, warnings } = setup();
  files.records.set(ID(7), "{ half a rec");
  const state = stateWith([record(1)]);
  await save(state);
  const loaded = reload();
  assert.deepEqual(Object.keys(loaded.records), [ID(1)]);
  assert.match(warnings.join("\n"), new RegExp(ID(7)));
  const next = setup(files);
  next.store.load();
  await next.save(state);
  assert.equal(files.records.get(ID(7)), "{ half a rec");
});

test("an id that isn't hof_ + 20 characters is never used as a file name", async () => {
  const { files, save, mainIds } = setup();
  const odd = [record(1, { id: "../../escape" }), record(2, { id: "hof_short" })];
  await save(stateWith(odd));
  await save(stateWith(odd));
  assert.deepEqual(mainIds(), ["../../escape", "hof_short"]);
  assert.equal(files.records.size, 0);
});

test("a pruned record's file is deleted only after the save without it has landed", async () => {
  const { files, store, save, reload } = setup();
  const state = stateWith([record(1), record(2)]);
  await save(state);
  delete state.records[ID(1)];
  files.refuseMain = true;
  await assert.rejects(store.write(store.snapshot(state)));
  await store.idle();
  assert.ok(files.records.has(ID(1)), "the save never landed");
  files.refuseMain = false;
  await save(state);
  assert.deepEqual([...files.records.keys()], [ID(2)]);
  assert.deepEqual(reload(), state);
});

test("the files are flushed before the rename, mode 0600 in a 0700 folder, and a restart reads them back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-store-"));
  try {
    const paths = { file: join(dir, "handoffs.json"), dir: join(dir, "handoff-records") };
    const make = () => createHandoffStore({ files: createHandoffFiles(paths) });
    const store = make();
    assert.equal(store.load(), null);
    const state = stateWith([record(1)]);
    await store.write(store.snapshot(state));
    await store.idle();
    await store.write(store.snapshot(state));
    assert.deepEqual(JSON.parse(readFileSync(paths.file, "utf-8")).records, {});
    assert.equal(statSync(paths.dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(paths.dir, `${ID(1)}.json`)).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(paths.dir), [`${ID(1)}.json`]);
    writeFileSync(join(paths.dir, "notes.txt"), "not a record");
    assert.deepEqual(make().load(), state);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a record file and its new folder are synced before the record counts as written; the main file is written as before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-flush-"));
  const probe = await open(join(dir, "probe"), "w");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const paths = { file: join(dir, "handoffs.json"), dir: join(dir, "handoff-records") };
  const target = join(paths.dir, `${ID(1)}.json`);
  const seen = [];
  const real = proto.sync;
  mock.method(proto, "sync", async function () {
    seen.push(existsSync(target));
    return real.call(this);
  });
  try {
    const files = createHandoffFiles(paths);
    await files.writeRecord(ID(1), "{}");
    assert.deepEqual(seen, [false, false], "the new folder's entry, then the data: both before the file has its name");
    await files.syncRecords();
    assert.deepEqual(seen, [false, false, true], "then the folder, for the rename");
    await files.writeMain("{}");
    assert.equal(seen.length, 3, "the main file is not flushed, as before");
  } finally {
    mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
