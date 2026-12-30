import { test } from "node:test";
import assert from "node:assert/strict";
import { statePath } from "../shared/paths.mjs";
import { MIN_FREE_BYTES, diskShortage, isRequestCheckout, requestCheckoutDir, scratchDir } from "./dataVolume.mjs";

const GiB = 1024 ** 3;
/** A box where `free` maps a folder to its free bytes; a folder not named is missing. */
const disks = (free) => async (dir) => {
  if (!(dir in free)) throw Object.assign(new Error("no such folder"), { code: "ENOENT" });
  return { bavail: free[dir] / 4096, bsize: 4096 };
};
const root = { MANTA_WORKTREE_ROOT: "/data/wt" };

test("the floor is 3 GB", () => assert.equal(MIN_FREE_BYTES, 3 * GiB));

test("a nearly full system disk is a shortage, also when the data volume has room", async () => {
  const short = await diskShortage("/repo", { env: root, home: "/home/u", statfs: disks({ "/home/u": 0.2 * GiB, "/data/wt": 100 * GiB }) });
  assert.equal(short?.directory, "/home/u");
});

test("the copy's volume is the data volume when there is one, else the project's", async () => {
  const statfs = disks({ "/home/u": 100 * GiB, "/data": 1 * GiB, "/repo": 100 * GiB });
  // (the root isn't there yet: its volume is its parent's)
  assert.equal((await diskShortage("/repo", { env: root, home: "/home/u", statfs }))?.directory, "/data/wt");
  assert.equal(await diskShortage("/repo", { env: {}, home: "/home/u", statfs }), null);
});

test("enough room is no shortage", async () => {
  assert.equal(await diskShortage("/repo", { env: {}, home: "/home/u", statfs: disks({ "/home/u": 3 * GiB, "/repo": 3 * GiB }) }), null);
});

test("a disk that can't be read holds nothing back, and says so", async () => {
  const warned = [];
  const statfs = async () => { throw Object.assign(new Error("io"), { code: "EIO" }); };
  assert.equal(await diskShortage("/repo", { env: {}, home: "/home/u", statfs, warn: (m) => warned.push(m) }), null);
  assert.match(warned[0], /free space/);
});

test("request checkouts and preparation files follow MANTA_WORKTREE_ROOT", () => {
  assert.equal(requestCheckoutDir("job_1", root), "/data/wt/.manta-request-checkouts/job_1");
  assert.equal(requestCheckoutDir("job_1", {}), statePath("request-checkouts", "job_1"));
  assert.equal(scratchDir(root), "/data/wt/.manta-tmp");
  assert.equal(scratchDir({}), null);
});

test("a checkout made before the root was set (or since changed) is still recognised", () => {
  assert.equal(isRequestCheckout("/home/u/.manta/request-checkouts/job_1", "job_1"), true);
  assert.equal(isRequestCheckout("/old/.manta-request-checkouts/job_1", "job_1"), true);
  assert.equal(isRequestCheckout("/repo", "job_1"), false);
  assert.equal(isRequestCheckout("/data/wt/repo-job_1", "job_1"), false);
  assert.equal(isRequestCheckout(undefined, "job_1"), false);
});
