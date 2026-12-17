import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, lstat, stat, readlink, symlink, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureScratchLink } from "./scratchLink.mjs";

// Every test builds its own little world in a temp dir: `root` stands in for the root disk's /tmp, `volume/opencode-tmp` for the
// data volume's folder, `record` for the state file, `proc` for /proc. Real files, no mocks.
async function world() {
  const base = await mkdtemp(join(tmpdir(), "manta-scratch-link-"));
  const w = {
    base,
    link: join(base, "root-tmp", "opencode"),
    target: join(base, "volume", "opencode-tmp"),
    record: join(base, "state", "scratch-link.json"),
    proc: join(base, "proc"),
  };
  await mkdir(join(base, "root-tmp"), { recursive: true });
  await mkdir(w.target, { recursive: true });
  await mkdir(w.proc, { recursive: true });
  w.opts = (extra = {}) => ({ linkPath: w.link, recordPath: w.record, procRoot: w.proc, log: () => {}, ...extra });
  w.remember = () => mkdir(join(base, "state"), { recursive: true }).then(() => writeFile(w.record, JSON.stringify({ target: w.target })));
  w.age = async (file, ms) => {
    const t = new Date(Date.now() - ms);
    await utimes(file, t, t);
  };
  return w;
}
const isLink = async (p) => (await lstat(p)).isSymbolicLink();
const HOUR = 3600_000;

test("a real /tmp/opencode on a box that remembers its volume folder becomes a link to it, with its contents moved over", async () => {
  const w = await world();
  await w.remember();
  await mkdir(join(w.link, "fse"), { recursive: true });
  await writeFile(join(w.link, "13-targeted.log"), "log");
  await writeFile(join(w.link, "fse", "a.txt"), "a");
  await w.age(join(w.link, "13-targeted.log"), HOUR);
  await w.age(join(w.link, "fse", "a.txt"), HOUR);
  await w.age(join(w.link, "fse"), HOUR);
  await writeFile(join(w.target, "already-on-volume"), "v");

  const r = await ensureScratchLink(w.opts());
  assert.equal(r.status, "relinked");
  assert.equal(await isLink(w.link), true);
  assert.equal(await readlink(w.link), w.target);
  assert.equal(await readFile(join(w.link, "13-targeted.log"), "utf8"), "log", "readable through the link");
  assert.equal(await readFile(join(w.target, "fse", "a.txt"), "utf8"), "a", "and really on the volume");
  assert.equal(await readFile(join(w.target, "already-on-volume"), "utf8"), "v");
  await rm(w.base, { recursive: true, force: true });
});

test("running it again changes nothing: the link is already right", async () => {
  const w = await world();
  await w.remember();
  await mkdir(w.link);
  assert.equal((await ensureScratchLink(w.opts())).status, "relinked");
  assert.equal((await ensureScratchLink(w.opts())).status, "ok");
  assert.equal(await readlink(w.link), w.target);
  await rm(w.base, { recursive: true, force: true });
});

test("a name that exists on both sides keeps both: the volume's copy is not overwritten", async () => {
  const w = await world();
  await w.remember();
  await mkdir(w.link);
  await writeFile(join(w.link, "same.txt"), "from root");
  await writeFile(join(w.target, "same.txt"), "from volume");
  await w.age(join(w.link, "same.txt"), HOUR);
  assert.equal((await ensureScratchLink(w.opts())).status, "relinked");
  assert.equal(await readFile(join(w.target, "same.txt"), "utf8"), "from volume");
  const copies = (await readdir(w.target)).filter((n) => n.startsWith("same.txt.from-root-"));
  assert.equal(copies.length, 1);
  assert.equal(await readFile(join(w.target, copies[0]), "utf8"), "from root");
  await rm(w.base, { recursive: true, force: true });
});

test("live scratch is never moved: a file written in the last 15 minutes leaves the real directory exactly as it was", async () => {
  const w = await world();
  await w.remember();
  await mkdir(join(w.link, "job"), { recursive: true });
  await writeFile(join(w.link, "job", "out.log"), "still being written");
  const r = await ensureScratchLink(w.opts());
  assert.equal(r.status, "busy");
  assert.equal(await isLink(w.link), false);
  assert.equal(await readFile(join(w.link, "job", "out.log"), "utf8"), "still being written");
  assert.deepEqual(await readdir(w.target), []);
  await rm(w.base, { recursive: true, force: true });
});

test("a process working inside the directory stops the move", async () => {
  const w = await world();
  await w.remember();
  await mkdir(join(w.link, "job"), { recursive: true });
  await writeFile(join(w.link, "job", "old.txt"), "x");
  await w.age(join(w.link, "job", "old.txt"), HOUR);
  await w.age(join(w.link, "job"), HOUR);
  await mkdir(join(w.proc, "4242"));
  await symlink(join(w.link, "job"), join(w.proc, "4242", "cwd"));
  await mkdir(join(w.proc, "self")); // not a pid: ignored
  assert.equal((await ensureScratchLink(w.opts())).status, "busy");
  assert.equal(await isLink(w.link), false);
  await rm(w.base, { recursive: true, force: true });
});

test("where /proc can't be read the move is not attempted (it can't be shown that nothing works inside)", async () => {
  const w = await world();
  await w.remember();
  await mkdir(w.link);
  assert.equal((await ensureScratchLink(w.opts({ procRoot: join(w.base, "no-proc") }))).status, "busy");
  assert.equal(await isLink(w.link), false);
  await rm(w.base, { recursive: true, force: true });
});

test("a box that has never had a link has nothing to restore: the real directory is left alone", async () => {
  const w = await world();
  await mkdir(w.link);
  await writeFile(join(w.link, "x"), "x");
  assert.equal((await ensureScratchLink(w.opts())).status, "no-record");
  assert.equal(await isLink(w.link), false);
  await rm(w.base, { recursive: true, force: true });
});

test("a working link is remembered, so a box that loses it later can restore it", async () => {
  const w = await world();
  await symlink(w.target, w.link);
  assert.equal((await ensureScratchLink(w.opts())).status, "ok");
  assert.deepEqual(JSON.parse(await readFile(w.record, "utf8")), { target: w.target });
  await rm(w.link); // the 2026-12-13 accident: the link is deleted ...
  assert.equal((await ensureScratchLink(w.opts())).status, "linked"); // ... and put back, nothing to move
  assert.equal(await readlink(w.link), w.target);
  await rm(w.base, { recursive: true, force: true });
});

test("when the volume's folder is not there (volume not mounted) nothing is moved or created", async () => {
  const w = await world();
  await w.remember();
  await rm(w.target, { recursive: true });
  await mkdir(w.link);
  await writeFile(join(w.link, "x"), "x");
  await w.age(join(w.link, "x"), HOUR);
  assert.equal((await ensureScratchLink(w.opts())).status, "target-missing");
  assert.equal(await isLink(w.link), false);
  assert.equal(await readFile(join(w.link, "x"), "utf8"), "x");
  await assert.rejects(lstat(w.target), { code: "ENOENT" });
  await rm(w.base, { recursive: true, force: true });
});

test("a move that fails half way loses nothing: what was not moved stays, the directory is not replaced, and the error is returned", async () => {
  const w = await world();
  await w.remember();
  await mkdir(w.link);
  await writeFile(join(w.link, "a.txt"), "a");
  await writeFile(join(w.link, "b.txt"), "b");
  await w.age(join(w.link, "a.txt"), HOUR);
  await w.age(join(w.link, "b.txt"), HOUR);
  let n = 0;
  const move = async (from, to) => {
    if (++n === 2) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    const { rename } = await import("node:fs/promises");
    await rename(from, to);
  };
  const r = await ensureScratchLink(w.opts({ move }));
  assert.equal(r.status, "failed");
  assert.match(r.error, /ENOSPC/);
  assert.equal(await isLink(w.link), false);
  const all = [...(await readdir(w.link)), ...(await readdir(w.target))].sort();
  assert.deepEqual(all, ["a.txt", "b.txt"], "each file is in exactly one place");
  await rm(w.base, { recursive: true, force: true });
});

// The real case is a move ACROSS filesystems (root disk to the volume), where rename fails with EXDEV and the move is a copy + remove.
// /dev/shm is a different filesystem from the temp dir on a Linux box; where it isn't (or doesn't exist) the test says so and skips.
test("a move across filesystems copies the contents (links included) and removes the originals", async (t) => {
  let other;
  try {
    other = await mkdtemp("/dev/shm/manta-scratch-link-");
    const w = await world();
    if ((await stat(other)).dev === (await stat(w.base)).dev) {
      await rm(other, { recursive: true, force: true });
      await rm(w.base, { recursive: true, force: true });
      return t.skip("no second filesystem here");
    }
    await rm(w.target, { recursive: true });
    w.target = join(other, "opencode-tmp");
    await mkdir(w.target);
    await w.remember();
    await mkdir(join(w.link, "fse"), { recursive: true });
    await writeFile(join(w.link, "fse", "a.txt"), "a");
    await symlink("fse/a.txt", join(w.link, "alias"));
    await w.age(join(w.link, "fse", "a.txt"), HOUR);
    await w.age(join(w.link, "fse"), HOUR);
    // the link itself was created just now: let the clock under test run an hour on instead of waiting
    const r = await ensureScratchLink(w.opts({ now: () => Date.now() + HOUR }));
    assert.equal(r.status, "relinked", r.error);
    assert.equal(await readFile(join(w.link, "fse", "a.txt"), "utf8"), "a");
    assert.equal(await readlink(join(w.target, "alias")), "fse/a.txt");
    await rm(w.base, { recursive: true, force: true });
  } catch (e) {
    if (e?.code === "ENOENT" && String(e.path ?? "").startsWith("/dev/shm")) return t.skip("no /dev/shm here");
    throw e;
  } finally {
    if (other) await rm(other, { recursive: true, force: true });
  }
});
