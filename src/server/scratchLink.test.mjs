import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, lstat, readlink, symlink, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureScratchLink, startScratchLinkKeeper } from "./scratchLink.mjs";

// Every test builds its own little world in a temp dir: `root` stands in for the root disk's /tmp, `volume/opencode-tmp` for the
// data volume's folder, `record` for the state file. Real files, no mocks.
async function world() {
  const base = await mkdtemp(join(tmpdir(), "manta-scratch-link-"));
  const w = {
    base,
    link: join(base, "root-tmp", "opencode"),
    target: join(base, "volume", "opencode-tmp"),
    record: join(base, "state", "scratch-link.json"),
  };
  await mkdir(join(base, "root-tmp"), { recursive: true });
  await mkdir(w.target, { recursive: true });
  w.opts = (extra = {}) => ({ linkPath: w.link, recordPath: w.record, log: () => {}, ...extra });
  w.remember = () => mkdir(join(base, "state"), { recursive: true }).then(() => writeFile(w.record, JSON.stringify({ target: w.target })));
  w.age = async (file, ms) => {
    const t = new Date(Date.now() - ms);
    await utimes(file, t, t);
  };
  return w;
}
const isLink = async (p) => (await lstat(p)).isSymbolicLink();
const HOUR = 3600_000;

test("a real /tmp/opencode with contents is NEVER moved while the server is live: it is left exactly as it was and reported as needing a relink", async () => {
  const w = await world();
  await w.remember();
  await mkdir(join(w.link, "fse"), { recursive: true });
  await writeFile(join(w.link, "13-targeted.log"), "log");
  await writeFile(join(w.link, "fse", "a.txt"), "a");
  // everything is old and no process is inside: the case the former 15-minute guard called safe to move
  for (const f of [join(w.link, "13-targeted.log"), join(w.link, "fse", "a.txt"), join(w.link, "fse")]) await w.age(f, HOUR);
  await writeFile(join(w.target, "already-on-volume"), "v");

  const r = await ensureScratchLink(w.opts());
  assert.equal(r.status, "needs-relink");
  assert.equal(await isLink(w.link), false, "still a real folder");
  assert.equal(await readFile(join(w.link, "13-targeted.log"), "utf8"), "log");
  assert.equal(await readFile(join(w.link, "fse", "a.txt"), "utf8"), "a");
  assert.deepEqual((await readdir(w.target)).sort(), ["already-on-volume"], "nothing was copied to the volume");
  assert.equal((await ensureScratchLink(w.opts())).status, "needs-relink", "and the next pass leaves it alone too");
  await rm(w.base, { recursive: true, force: true });
});

test("an empty real /tmp/opencode is left alone as well: only a missing link is ever created", async () => {
  const w = await world();
  await w.remember();
  await mkdir(w.link);
  assert.equal((await ensureScratchLink(w.opts())).status, "needs-relink");
  assert.equal(await isLink(w.link), false);
  await rm(w.base, { recursive: true, force: true });
});

test("a link that is already right is left as it is", async () => {
  const w = await world();
  await w.remember();
  await symlink(w.target, w.link);
  assert.equal((await ensureScratchLink(w.opts())).status, "ok");
  assert.equal((await ensureScratchLink(w.opts())).status, "ok");
  assert.equal(await readlink(w.link), w.target);
  await rm(w.base, { recursive: true, force: true });
});

test("a link-or-folder that is neither (a plain file) is reported, not touched", async () => {
  const w = await world();
  await w.remember();
  await writeFile(w.link, "x");
  const r = await ensureScratchLink(w.opts());
  assert.equal(r.status, "failed");
  assert.match(r.error, /neither a link nor a folder/);
  assert.equal(await readFile(w.link, "utf8"), "x");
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

test("when the volume's folder is not there (volume not mounted) nothing is created and a deleted link is not restored", async () => {
  const w = await world();
  await w.remember();
  await rm(w.target, { recursive: true });
  assert.equal((await ensureScratchLink(w.opts())).status, "target-missing");
  await assert.rejects(lstat(w.link), { code: "ENOENT" });
  await assert.rejects(lstat(w.target), { code: "ENOENT" });
  await rm(w.base, { recursive: true, force: true });
});

test("the keeper reports a real folder once, with what to do, and leaves it untouched", async () => {
  const w = await world();
  await w.remember();
  await mkdir(w.link);
  await writeFile(join(w.link, "x"), "x");
  const lines = [];
  const stop = startScratchLinkKeeper({ ...w.opts(), log: (m) => lines.push(m), everyMs: 20 });
  await new Promise((r) => setTimeout(r, 150));
  stop();
  assert.equal(lines.length, 1, "one line, not one per pass");
  assert.match(lines[0], /needs-relink.*relink it to the data volume while the box is idle/);
  assert.equal(await isLink(w.link), false);
  assert.equal(await readFile(join(w.link, "x"), "utf8"), "x");
  await rm(w.base, { recursive: true, force: true });
});
