// What the box runs on a paused machine it started again (`rescue.mjs`), as the worker's user: the worker's own saving step (`keep` of
// src/worker/git.mjs) for a machine whose worker is off, whatever release it was made by. It is sent to the machine with `saveWork.mjs`
// and imports only Node's own modules. Standard input: { saver, repo, copy, out, jobId, attempt, baseSha, branch }. Standard output: one line,
// { looked: false, why } | { looked: true, nothing: true, noBranch? } | { looked: true, sha, left?, noBranch? }, with the bundle of the saved
// state at `out`. `why` is in this script's words, never Git's. `noBranch`: the task's own branch is gone, so what it held is not accounted for.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const { saver, repo, copy, out, jobId, attempt, baseSha, branch } = JSON.parse(readFileSync(0, "utf8"));
const { KEPT_REF_PREFIX, createSaveWork } = await import(pathToFileURL(saver).href);
const SAFE = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "submodule.recurse=false", "filter.lfs.smudge=", "filter.lfs.process=", "filter.lfs.required=false"].flatMap((c) => ["-c", c]);
const exec = (args, { env, timeoutMs } = {}) =>
  run("git", [...SAFE, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1", ...env }, timeout: timeoutMs, maxBuffer: 1 << 26 });
const git = async (dir, ...args) => (await exec(["-C", dir, ...args])).stdout.trim();
const commit = (rev) => git(repo, "rev-parse", "-q", "--verify", `${rev}^{commit}`).catch((e) => (e.code === 1 ? null : Promise.reject(e)));
const say = (report) => process.stdout.write(`${JSON.stringify(report)}\n`);

let step = "reading its folder";
async function look() {
  // no code, or a folder a restore left half done: nothing here can say what the task left
  if (!existsSync(join(repo, ".git"))) return say({ looked: false, why: "no code in its folder" });
  if (!(await commit("HEAD"))) return say({ looked: false, why: "no commit in its folder" });
  if (existsSync(join(repo, ".git", "manta-restoring"))) return say({ looked: false, why: "a restore of its folder was not finished" });
  const mark = `refs/manta/delivered/${createHash("sha256").update(jobId).digest("hex").slice(0, 16)}-${attempt}`;
  const onBox = [];
  for (const rev of [baseSha, mark]) {
    const sha = await commit(rev);
    if (sha) onBox.push(sha);
  }
  const noBranch = (await commit(`refs/heads/${branch}`)) ? {} : { noBranch: true };
  const fetched = existsSync(copy) ? (await git(copy, "for-each-ref", "--format=%(objectname)", "refs/heads")).split("\n").filter(Boolean) : [];
  step = "saving its files";
  const saved = await createSaveWork({ git: exec, addTimeoutMs: 8 * 60_000 }).saveAnyway({ worktree: repo, taskId: jobId, savedAt: Date.now(), base: baseSha, have: [...onBox, ...fetched] });
  if (!saved) return say({ looked: true, nothing: true, ...noBranch });
  step = "packing what it saved";
  await git(repo, "bundle", "create", out, `${KEPT_REF_PREFIX}${jobId}`, ...onBox.map((sha) => `^${sha}`));
  say({ looked: true, sha: saved.sha, ...(saved.left ? { left: { count: saved.left.count } } : {}), ...noBranch });
}

await look().catch((e) => say({ looked: false, why: `${step} failed (${e?.killed ? "time limit" : Number.isInteger(e?.code) ? `status ${e.code}` : (e?.code ?? e?.name)})` }));
