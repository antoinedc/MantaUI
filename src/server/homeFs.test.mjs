import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import * as homeFs from "./homeFs.mjs";
import { publicBaseUrl } from "./gatewayRegister.mjs";
import { createStoreBackup, removeStaleTempFiles, readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { createKnowledgeStore } from "./knowledge/store.mjs";
import { expireArtifacts, listOutbox, markAnnounced, pushArtifact, sidecarPath } from "./outbox.mjs";
import { readMemoryFile, removeMemoryDir, writeMemoryFile } from "./routines.mjs";
import { copyOpened, openSendable } from "./sendableFile.mjs";

const before = process.env.MANTA_STATE_HOME;
const roots = [];
after(() => {
  process.env.MANTA_STATE_HOME = before;
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

let home, hidden, secret, state;
const SECRET = "invented-secret-value";
const put = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const link = (target, at) => {
  mkdirSync(dirname(at), { recursive: true });
  rmSync(at, { recursive: true, force: true });
  symlinkSync(target, at);
  return at;
};
const text = (path) => readFileSync(path, "utf8");
const isLink = (path) => lstatSync(path).isSymbolicLink();
const lock = () => put(join(hidden, "bin", "manta-lock"), "launcher");

function box() {
  const root = mkdtempSync(join(tmpdir(), "homefs-"));
  roots.push(root);
  home = join(root, "home");
  hidden = join(root, `.manta-${userInfo().username}`);
  state = join(home, ".manta");
  mkdirSync(state, { recursive: true });
  secret = put(join(hidden, ".manta", "secrets.json"), SECRET);
  process.env.MANTA_STATE_HOME = home;
}

describe("with the command lock on", () => {
  beforeEach(() => {
    box();
    lock();
  });

  test("a linked routine note is not read out; an ordinary one is", async () => {
    link(secret, join(state, "routines", "r1", "memory.md"));
    assert.equal(await readMemoryFile("r1"), "");
    await writeMemoryFile("r2", "note");
    assert.equal(await readMemoryFile("r2"), "note");
  });

  test("a linked knowledge page is not read out; an ordinary one is", async () => {
    const dir = join(state, "knowledge");
    put(join(dir, "user", "ok.md"), "page");
    link(secret, join(dir, "user", "linked.md"));
    link(dirname(secret), join(dir, "commons"));
    const store = createKnowledgeStore({ dir, git: { run: async () => "" } });
    assert.equal(await store.read("user/ok.md"), "page");
    await assert.rejects(store.read("user/linked.md"), { name: "RefusedFileError" });
    await assert.rejects(store.read("commons/secrets.json"), { name: "RefusedFileError" });
  });

  test("writing over a linked routine note, JSON store or knowledge page lands in the home", async () => {
    const note = link(secret, join(state, "routines", "r1", "memory.md"));
    await writeMemoryFile("r1", "new note");
    const json = link(secret, join(state, "widgets.json"));
    await writeJsonAtomic(json, "{}", { mode: 0o600 });
    const flushed = link(secret, join(state, "flushed.json"));
    await writeJsonAtomic(flushed, "[]", { flush: true });
    const dir = join(state, "knowledge");
    const page = link(secret, join(dir, "user", "p.md"));
    await createKnowledgeStore({ dir, git: { run: async () => "" } }).commit({ path: "user/p.md", content: "page", message: "m" });
    assert.equal(text(secret), SECRET);
    for (const [at, want] of [[note, "new note"], [json, "{}"], [flushed, "[]"], [page, "page"]]) {
      assert.equal(isLink(at), false, at);
      assert.equal(text(at), want);
    }
    assert.equal(readJsonSync(json, null) !== null, true);
  });

  test("a linked delivery note is neither read nor written through", async () => {
    const source = put(join(home, "work", "report.txt"), "report");
    const root = join(home, ".manta-outbox");
    const side = link(secret, sidecarPath(join(root, "ses_1", "report.txt")));
    const sent = await pushArtifact(source, "ses_1", { root, messageID: "msg_1" });
    assert.equal(sent.ok, true);
    assert.equal(text(secret), SECRET);
    assert.equal(isLink(side), false);
    assert.equal(JSON.parse(text(side)).messageID, "msg_1");
    const json = put(join(hidden, ".manta", "other.json"), '{"messageID":"from-hidden"}');
    link(json, side);
    assert.equal((await listOutbox(root))[0].messageID, null);
    await markAnnounced(join(root, "ses_1", "report.txt"));
    assert.equal(text(json), '{"messageID":"from-hidden"}');
    assert.equal(isLink(side), false);
  });

  test("a folder that is a link into the hidden folder is not written, emptied or removed", async () => {
    const old = put(join(hidden, "keep", "old.txt"), "keep");
    utimesSync(old, new Date(0), new Date(0));
    link(join(hidden, "keep"), join(state, "routines", "r1"));
    await assert.rejects(writeMemoryFile("r1", "x"), { name: "RefusedFileError" });
    link(join(hidden, "keep"), join(state, "linked"));
    await assert.rejects(writeJsonAtomic(join(state, "linked", "new", "a.json"), "{}"), { name: "RefusedFileError" });
    await assert.rejects(homeFs.rm(join(state, "linked", "old.txt"), { force: true }), { name: "RefusedFileError" });
    const root = link(hidden, join(home, ".manta-outbox"));
    await expireArtifacts(root, { ttlMs: 1 });
    await assert.rejects(pushArtifact(put(join(home, "s.txt"), "s"), "keep", { root }).then((r) => assert.fail(r.error)), /secret files|keep/);
    assert.deepEqual(readdirSync(join(hidden, "keep")), ["old.txt"]);
    put(`${secret}.tmp-1-2-3`, "t");
    utimesSync(`${secret}.tmp-1-2-3`, new Date(0), new Date(0));
    assert.equal(await removeStaleTempFiles(join(state, "linked", "..", "secrets.json")), 0);
    link(join(hidden, ".manta"), join(state, "hid"));
    assert.equal(await removeStaleTempFiles(join(state, "hid", "secrets.json")), 0);
    assert.equal(existsSync(`${secret}.tmp-1-2-3`), true);
    await removeMemoryDir("r1");
    assert.equal(text(old), "keep");
  });

  test("swapping the folder after it was checked never reaches the hidden folder", async () => {
    const source = put(join(home, "work", "a.txt"), "copy me");
    const target = put(join(hidden, "keep", "a.txt"), "keep");
    let n = 0;
    const swapping = (dir) => ({
      checked: () => {
        renameSync(dir, `${dir}.was-${++n}`);
        symlinkSync(join(hidden, "keep"), dir);
      },
    });
    const write = join(state, "w");
    mkdirSync(write);
    await homeFs.writeFile(join(write, "a.txt"), "new", undefined, swapping(write));
    assert.equal(text(join(`${write}.was-1`, "a.txt")), "new");

    const dest = join(state, "d");
    mkdirSync(dest);
    const opened = await openSendable(source);
    try {
      // the first swap moves the folder aside; the copy that follows must be refused or land in the folder that was checked
      await copyOpened(opened, join(dest, "a.txt"), swapping(dest)).catch((e) => assert.equal(e.name, "RefusedFileError"));
    } finally {
      await opened.handle.close();
    }
    assert.equal(text(target), "keep");
    assert.deepEqual(readdirSync(join(hidden, "keep")), ["a.txt"]);
  });

  test("simultaneous writes and sends into a new folder all succeed", async () => {
    const sources = [1, 2, 3].map((i) => put(join(home, "work", `${i}.txt`), "a"));
    const root = join(home, ".manta-outbox");
    for (let round = 0; round < 20; round += 1) {
      await Promise.all([1, 2, 3].map((i) => writeJsonAtomic(join(state, `w${round}`, "in", `${i}.json`), "{}")));
      const sent = await Promise.all(sources.map((source) => pushArtifact(source, `ses_${round}`, { root })));
      assert.deepEqual(sent.map((r) => r.ok), [true, true, true]);
    }
  });

  test("removing a routine while an inner folder is swapped empties it inside the hidden folder only", async () => {
    const keep = join(hidden, "keep");
    for (let i = 0; i < 20; i += 1) put(join(keep, `${i}.txt`), "keep");
    const moved = new Set();
    const watcher = watch(hidden, (_event, name) => name?.startsWith("removing-") && moved.add(name));
    try {
      for (let round = 0; round < 60; round += 1) {
        const dir = join(state, "routines", `r${round}`);
        const inner = join(dir, "inner");
        for (let i = 0; i < 20; i += 1) put(join(inner, `${i}.txt`), "x");
        let done = false;
        const removal = removeMemoryDir(`r${round}`).finally(() => (done = true));
        while (!done) {
          try {
            renameSync(inner, `${inner}.was`);
            symlinkSync(keep, inner);
          } catch {
            // the folder is gone, or already swapped
          }
          await new Promise(setImmediate);
        }
        // what the swapper left behind after the folder was moved away is its own
        await removal;
        assert.equal(readdirSync(keep).length, 20, `round ${round}`);
      }
      for (let i = 0; i < 100 && moved.size < 60; i += 1) await new Promise((r) => setTimeout(r, 10));
    } finally {
      watcher.close();
    }
    assert.equal(moved.size, 60);
    assert.deepEqual(readdirSync(hidden).filter((n) => n.startsWith("removing-")), []);
  });

  test("a linked store gets no backup; an ordinary one does", async () => {
    const linked = link(secret, join(state, "linked.json"));
    const refused = await createStoreBackup(linked, { log: () => {} }).ensure();
    assert.equal(refused.ok, false);
    const plain = put(join(state, "plain.json"), "{}");
    const made = await createStoreBackup(plain).ensure();
    assert.equal(made.status, "created");
    assert.equal(text(made.backup), "{}");
    assert.deepEqual(readdirSync(state).filter((n) => n.includes(".pre-compact-") || n.includes(".tmp-")).map((n) => n.split(".")[0]), ["plain"]);
  });

  test("the hosting address is found beside the home, not beside the moved sign-in file", () => {
    put(join(state, "ingress.json"), JSON.stringify({ mode: "tailscale", serverUrl: "https://box.example.ts.net" }));
    put(join(hidden, ".manta", "auth.json"), "{}");
    assert.equal(publicBaseUrl(), "https://box.example.ts.net");
  });
});

describe("with the command lock off", () => {
  beforeEach(box);

  test("links left by an earlier move still work for reads and writes", async () => {
    const note = put(join(hidden, "n.md"), "old");
    const at = link(note, join(state, "routines", "r1", "memory.md"));
    assert.equal(await readMemoryFile("r1"), "old");
    await writeMemoryFile("r1", "new");
    assert.equal(text(note), "new");
    assert.equal(isLink(at), true);
    const json = link(secret, join(state, "secrets.json"));
    await writeJsonAtomic(json, '{"a":1}');
    assert.deepEqual(readJsonSync(json, null), { a: 1 });
    assert.equal(isLink(json), true);
    assert.equal(text(secret), '{"a":1}');
  });
});

describe("copies of a sent file", () => {
  beforeEach(box);

  test("a destination folder that leads to a secret place is refused", async () => {
    const source = put(join(home, "work", "a.txt"), "a");
    link(join(hidden, ".manta"), join(home, "out"));
    const opened = await openSendable(source);
    try {
      await assert.rejects(copyOpened(opened, join(home, "out", "a.txt")), { name: "RefusedFileError" });
    } finally {
      await opened.handle.close();
    }
  });

  test("another process's files under /proc are refused", async () => {
    await assert.rejects(openSendable("/proc/self/environ"), { name: "RefusedFileError" });
  });

  test("a delivery snapshot that is a secret file is refused", async () => {
    const source = put(join(home, "work", "a.txt"), "a");
    const snapshot = link(secret, join(home, "snap"));
    const root = join(home, ".manta-outbox");
    const deliveryCapture = { prepare: async () => ({ path: snapshot, receiptId: "r", complete: async () => {} }) };
    const sent = await pushArtifact(source, "ses_1", { root, deliveryCapture });
    assert.equal(sent.ok, false);
    assert.equal(existsSync(join(root, "ses_1", "a.txt")), false);
  });
});
