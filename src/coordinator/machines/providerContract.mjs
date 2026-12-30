// What every provider of `provider.mjs` passes. Test support: a test file calls `providerContract` with its harness.
//
// `harness()` → a fresh {
//   provider, logs (what the provider logged), files (name → bytes, what an image of it is built from),
//   stranger(name) → id of a machine of that name that the provider didn't make,
//   strangerImage() → { id, slug } of an image it didn't make,
//   answers: { refused, full, other }, lists of functions, each arranging what the account answers to the next `make`,
//   timers(id) → { stopsAfterMs, goneAfterMs }, what the machine does with this server down,
//   looksThrough(), for a provider that can fetch: the script run on a machine says it looked and found nothing }
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ulid } from "../../shared/workerProtocol/ids.mjs";

const HOUR = 3600000;
const LOGIN = { token: "MARKER-model-token" };
const CODE = "MARKER-enrol-code";

function project() {
  const dir = mkdtempSync(join(tmpdir(), "d-c-"));
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a"), "a");
  git("add", "a");
  git("commit", "-qm", "c");
  return { id: "proj", repoDir: dir, ref: "refs/heads/main" };
}

export function providerContract(title, harness) {
  async function world() {
    const w = await harness();
    const p = w.provider;
    const size = p.sizes({ cpu: 2, memoryGiB: 4 });
    let builder;
    w.image = await p.buildImage({ name: p.machineName("build", ulid()), image: p.imageName("proj", "0".repeat(64), "abc123"), size, limitMs: HOUR, project: project(), files: w.files, made: (id) => (builder = id) });
    await p.remove(builder);
    w.name = () => p.machineName("task", ulid());
    w.make = (name = w.name(), made = () => {}) => p.make({ name, image: w.image, size, limitMs: HOUR, tag: "job-1:1", login: LOGIN, made });
    w.rest = (id, forMs = 24 * HOUR) => p.rest(id, { forMs, ageMs: 1000, expiring: () => {}, unsure: (e) => assert.fail(e) });
    w.listed = async () => (await p.list()).map((m) => m.id);
    return w;
  }
  const is = (name, fn) => test(`${title}: ${name}`, async () => fn(await world()));

  is("a machine made is started, read by id and by name, listed, and removed; a missing one is null and removing it is fine", async (w) => {
    const name = w.name();
    let told;
    const { id, kind } = await w.make(name, (known) => (told = known));
    assert.equal(told, id);
    assert.ok(kind);
    await w.provider.start(id, { url: "https://box.example", code: CODE, workerId: ulid(), login: LOGIN }, { timeoutMs: 20000 });
    const machine = await w.provider.get(id);
    assert.deepEqual([machine.id, machine.name, machine.state], [id, name, "running"]);
    assert.equal((await w.provider.get(name)).id, id);
    assert.deepEqual(await w.listed(), [id]);
    await w.provider.remove(id);
    assert.equal(await w.provider.get(id), null);
    assert.equal(await w.provider.get(name), null);
    await w.provider.remove(id);
    await w.provider.remove(name);
    assert.deepEqual(await w.listed(), []);
  });

  is("make never touches a machine it didn't make; remove of it does nothing and is logged; list gives only ours", async (w) => {
    const name = w.name();
    const other = await w.stranger(name);
    await assert.rejects(w.make(name));
    for (const ref of [other, name]) {
      const before = w.logs.length;
      await w.provider.remove(ref);
      assert.ok(w.logs.length > before, "logged");
    }
    assert.ok(await w.provider.get(other));
    const { id } = await w.make();
    assert.deepEqual(await w.listed(), [id]);
  });

  is("after a cut the caller removes by name, then makes again", async (w) => {
    const name = w.name();
    await assert.rejects(w.make(name, () => { throw new Error("cut"); }), /cut/);
    await w.provider.remove(name);
    assert.equal(await w.provider.get(name), null);
    const { id } = await w.make(name);
    assert.deepEqual(await w.listed(), [id]);
  });

  is("rest and wake; resting a resting machine is success", async (w) => {
    const { id } = await w.make();
    let told = 0;
    await w.provider.rest(id, { forMs: 24 * HOUR, ageMs: 1000, expiring: () => told++, unsure: (e) => assert.fail(e) });
    assert.equal(told, 1);
    assert.equal((await w.provider.get(id)).state, "paused");
    await w.rest(id);
    assert.equal((await w.provider.get(id)).state, "paused");
    assert.equal((await w.provider.room({ id })).machine.id, id);
    let ready = 0;
    await w.provider.wake(id, { limitMs: HOUR, ageMs: 2000, tag: "job-1:2", login: LOGIN, ready: () => ready++ });
    assert.equal(ready, 1);
    assert.equal((await w.provider.get(id)).state, "running");
    await w.provider.login(id, { token: "MARKER-new-token" });
  });

  is("a machine stops and disappears by itself when this server is down", async (w) => {
    const { id } = await w.make();
    let t = w.timers(id);
    assert.ok(t.stopsAfterMs <= HOUR && t.goneAfterMs < Infinity && t.goneAfterMs > 0);
    await w.rest(id, 24 * HOUR);
    assert.ok(w.timers(id).goneAfterMs <= 24 * HOUR);
    await w.provider.wake(id, { limitMs: 2 * HOUR, ageMs: 2000, tag: "job-1:2", login: LOGIN, ready: () => {} });
    t = w.timers(id);
    assert.ok(t.stopsAfterMs <= 2 * HOUR && t.goneAfterMs < Infinity && t.goneAfterMs > 0);
  });

  is("what a task left is fetched from a resting machine with the worker off, and its expiry holds; or the provider says it can't", async (w) => {
    const { id } = await w.make();
    await w.rest(id, 48 * HOUR);
    const ask = { files: { "saveWork.mjs": Buffer.from("x") }, input: {}, limitMs: 600000, forMs: 24 * HOUR, ageMs: 1000, signal: new AbortController().signal, receive: async (report, stream) => ({ report, stream }) };
    if (!w.provider.canFetch()) {
      await assert.rejects(w.provider.fetchWork(id, ask), /can't be fetched/);
      assert.equal((await w.provider.get(id)).state, "paused");
      return;
    }
    w.looksThrough();
    assert.deepEqual(await w.provider.fetchWork(id, ask), { report: { looked: true, nothing: true }, stream: null });
    assert.equal((await w.provider.get(id)).state, "running", "the caller rests it");
    const t = w.timers(id);
    assert.ok(t.stopsAfterMs <= 600000 && t.goneAfterMs <= 24 * HOUR);
    await w.rest(id);
    // given up before it began: the machine is not started
    await assert.rejects(w.provider.fetchWork(id, { ...ask, signal: AbortSignal.abort(new Error("given up")) }), /given up/);
    assert.equal((await w.provider.get(id)).state, "paused");
  });

  is("a running machine given more time stops by itself that much later", async (w) => {
    const { id } = await w.make();
    await w.provider.extend(id, { limitMs: 3 * HOUR });
    const t = w.timers(id);
    assert.ok(t.stopsAfterMs > HOUR && t.stopsAfterMs <= 3 * HOUR);
    assert.equal((await w.provider.get(id)).state, "running");
  });

  is("an image built is there as ours until dropped; dropping one that isn't ours does nothing and is logged", async (w) => {
    const ours = async () => (await w.provider.images()).filter((i) => i.ours);
    const [built] = await ours();
    assert.equal(built.id, w.image);
    const other = await w.strangerImage();
    await w.provider.dropImage(other);
    assert.ok((await w.provider.images()).some((i) => i.id === other.id));
    assert.match(w.logs.join("\n"), new RegExp(other.id));
    await w.provider.dropImage({ id: built.id, slug: built.name });
    assert.deepEqual(await ours(), []);
  });

  is("errors and logs carry no login or enrol code", async (w) => {
    const taken = w.name();
    await w.stranger(taken);
    const bad = { token: "MARKER with a space" };
    const failures = [
      async () => w.provider.checkLogin(bad),
      () => w.make(taken),
      () => w.provider.start("no-such-machine", { url: "https://box.example", code: CODE, workerId: ulid() }, { timeoutMs: 20000 }),
      () => w.provider.login("no-such-machine", LOGIN),
      () => w.provider.login("no-such-machine", bad),
    ];
    for (const failure of failures) await assert.rejects(failure, (e) => !`${e.message}\n${e.stack}\n${JSON.stringify(e)}`.includes("MARKER"));
    assert.doesNotMatch(w.logs.join("\n"), /MARKER/);
  });

  is("says why the account said no: refused, full, or null for anything else", async (w) => {
    // (`fullIs`: a provider whose room comes back by itself says "busy" when it has none)
    for (const [kind, why] of [["refused", "refused"], ["full", w.fullIs ?? "full"], ["other", null]]) {
      assert.ok(w.answers[kind].length, `the harness arranges "${kind}"`);
      for (const arrange of w.answers[kind]) {
        arrange();
        const error = await w.make().then(() => assert.fail(`${kind}: make did not fail`), (e) => e);
        assert.equal(w.provider.refusal(error), why, `${kind}: ${error.message}`);
      }
    }
  });

  is("says what size a machine really has, and how many more may run", async (w) => {
    const size = w.provider.sizes({ cpu: 3, memoryGiB: 5 });
    assert.ok(size.cpu >= 3 && size.memoryGiB >= 5 && size.storageGiB > 0);
    const room = await w.provider.room();
    assert.ok(Number.isInteger(room.more));
    assert.equal(room.machine, null);
  });
}
