import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, lstat, readlink, symlink, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureScratchLink, createScratchLinkChecker, startScratchLinkKeeper } from "./scratchLink.mjs";

// Every test builds its own little world in a temp dir: `root-tmp` stands in for the root disk's /tmp, `volume/opencode-tmp` for the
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
  w.opts = (extra = {}) => ({ linkPath: w.link, recordPath: w.record, ...extra });
  w.remember = () => mkdir(join(base, "state"), { recursive: true }).then(() => writeFile(w.record, JSON.stringify({ target: w.target })));
  return w;
}
const isLink = async (p) => (await lstat(p)).isSymbolicLink();
const HOUR = 3600_000;

test("a link that was deleted is put back, pointing at the remembered volume folder", async () => {
  const w = await world();
  await w.remember();
  const r = await ensureScratchLink(w.opts());
  assert.equal(r.status, "linked");
  assert.equal(await isLink(w.link), true);
  assert.equal(await readlink(w.link), w.target);
  await rm(w.base, { recursive: true, force: true });
});

test("a real /tmp/opencode is never touched, however old its files are and whatever the box remembers: nothing is moved, copied or removed", async () => {
  const w = await world();
  await w.remember();
  await mkdir(join(w.link, "fse"), { recursive: true });
  await writeFile(join(w.link, "13-targeted.log"), "log");
  await writeFile(join(w.link, "fse", "a.txt"), "a");
  const old = new Date(Date.now() - 48 * HOUR);
  for (const f of [join(w.link, "13-targeted.log"), join(w.link, "fse", "a.txt"), join(w.link, "fse")]) await utimes(f, old, old);
  await writeFile(join(w.target, "already-on-volume"), "v");

  const r = await ensureScratchLink(w.opts());
  assert.equal(r.status, "real-folder");
  assert.equal(await isLink(w.link), false);
  assert.deepEqual((await readdir(w.link)).sort(), ["13-targeted.log", "fse"]);
  assert.equal(await readFile(join(w.link, "fse", "a.txt"), "utf8"), "a");
  assert.deepEqual(await readdir(w.target), ["already-on-volume"], "nothing was moved to the volume");

  // a job writing while the pass runs again changes nothing either: the folder stays whole, in one place
  await writeFile(join(w.link, "new-job.log"), "live");
  assert.equal((await ensureScratchLink(w.opts())).status, "real-folder");
  assert.deepEqual((await readdir(w.link)).sort(), ["13-targeted.log", "fse", "new-job.log"]);
  assert.deepEqual(await readdir(w.target), ["already-on-volume"]);
  await rm(w.base, { recursive: true, force: true });
});

test("running it again changes nothing: the link is already right", async () => {
  const w = await world();
  await w.remember();
  assert.equal((await ensureScratchLink(w.opts())).status, "linked");
  assert.equal((await ensureScratchLink(w.opts())).status, "ok");
  assert.equal(await readlink(w.link), w.target);
  await rm(w.base, { recursive: true, force: true });
});

test("a box that has never had a link has nothing to restore: nothing is created and a real directory is left alone", async () => {
  const w = await world();
  assert.equal((await ensureScratchLink(w.opts())).status, "no-record");
  await assert.rejects(lstat(w.link), { code: "ENOENT" });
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
  assert.equal((await ensureScratchLink(w.opts())).status, "linked"); // ... and put back
  assert.equal(await readlink(w.link), w.target);
  await rm(w.base, { recursive: true, force: true });
});

test("when the volume's folder is not there (volume not mounted) no link is made and the volume folder is not created", async () => {
  const w = await world();
  await w.remember();
  await rm(w.target, { recursive: true });
  assert.equal((await ensureScratchLink(w.opts())).status, "target-missing");
  await assert.rejects(lstat(w.link), { code: "ENOENT" });
  await assert.rejects(lstat(w.target), { code: "ENOENT" });
  await rm(w.base, { recursive: true, force: true });
});

test("something that is neither a link nor a folder is reported as failed and left alone", async () => {
  const w = await world();
  await w.remember();
  await writeFile(w.link, "a file");
  const r = await ensureScratchLink(w.opts());
  assert.equal(r.status, "failed");
  assert.match(r.error, /neither a link nor a folder/);
  assert.equal(await readFile(w.link, "utf8"), "a file");
  await rm(w.base, { recursive: true, force: true });
});

test("the keeper says once that /tmp/opencode is a real folder, and once when it restores a deleted link; a healthy link is silent", async () => {
  const w = await world();
  await w.remember();
  await mkdir(w.link);
  const lines = [];
  const stop = startScratchLinkKeeper({ ...w.opts(), log: (m) => lines.push(m), everyMs: 20 });
  await new Promise((r) => setTimeout(r, 120));
  stop();
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /real folder/);

  await rm(w.link, { recursive: true });
  lines.length = 0;
  const stop2 = startScratchLinkKeeper({ ...w.opts(), log: (m) => lines.push(m), everyMs: 20 });
  await new Promise((r) => setTimeout(r, 120));
  stop2();
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /linked it to the data volume again/);
  assert.equal(await readlink(w.link), w.target);
  await rm(w.base, { recursive: true, force: true });
});

test("a checker shared by the keeper and a job launch says a real folder once, however many times either asks; concurrent asks share one pass", async () => {
  const w = await world();
  await w.remember();
  await mkdir(w.link);
  const lines = [];
  const check = createScratchLinkChecker({ ...w.opts(), log: (m) => lines.push(m) });
  const [a, b] = await Promise.all([check(), check()]);
  assert.equal(a.status, "real-folder");
  assert.equal(b, a, "the second ask joined the pass already running");
  assert.equal((await check()).status, "real-folder");
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /real folder/);
  assert.equal(await isLink(w.link), false, "the real folder is left as it is");

  // a job launch finds the link deleted: it is back when the check returns, before anything could write there
  await rm(w.link, { recursive: true });
  assert.equal((await check()).status, "linked");
  assert.equal(await readlink(w.link), w.target);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /linked it to the data volume again/);
  await rm(w.base, { recursive: true, force: true });
});
