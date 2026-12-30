// How the code comes onto the machine and the commits leave it (R1 D8): git bundles over HTTPS with the worker's own credential. The
// machine has no forge login, its clone's remotes point nowhere, and nothing here commits to a branch: what is in no commit is saved
// beside them (`keep`, saveWork.mjs).
//
//   checkout({ jobId, attempt, workdir, signal }) → { path, baseSha, restored? }
//       restored, only with `workdir.kept`: "applied" (the saved files are back, uncommitted) | "there" (this folder applied or saved exactly
//       that state before: it is the truth) | "moved" (the branch is not at the saved HEAD) | "failed" (the state did not come, did not apply,
//       or is not one this folder had; a folder a round has worked in is never written over).
//       An apply that can't be undone rejects ("half_restored"), then and on every later try; `keep` sends nothing of such a folder
//   deliver({ jobId, attempt, path, branch, baseSha, signal? }) → { headSha, commits, delivered }     delivered:false = the upload failed
//   stranded({ path, branch, baseSha }) → string[]                                          commits that are on no branch `deliver` sends
//   keep({ jobId, attempt, baseSha, path?, signal })                                        what the task left, sent to a reference of the box:
//       { kept: { sha, left?, notes? } | null }   null = nothing was left
//       { kept: null, failed: true, retry, left? } the box did not take it; `retry: false` = it will not. A save that can't be made rejects
//   fetchCopy({ jobId, attempt, branch? }) → { ok: true, copyPath, updated, note? }          what `git_fetch` gives the agent: `HTTP.latest`
//
// `deliver` sends the branch as the machine has it, rewritten history included; the box decides what it takes (a 409 says why not).
// `checkout` never forces: a branch that went another way than the run's base is reported (an error with code "rewritten").
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { KEPT_REF_PREFIX, createSaveWork } from "../shared/saveWork.mjs";
import { BRANCH_DIFFERS_HEADER, HEAD_HEADER, HTTP, parseRefs, REFS_HEADER } from "../shared/workerProtocol/index.mjs";

const run = promisify(execFile);
/** The address every remote of the machine's clone is given: it resolves to nothing. */
const NO_ADDRESS = "manta://no-address";
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** How many ref tips a request names as "already here". */
const HAVE_LIMIT = 200;
/** In `.git` from before the saved files are laid down until they are all there, or all gone again. */
const HALF_RESTORED = "manta-restoring";
/** For the one call of a save that reads every changed file. */
const SAVE_TIMEOUT_MS = 10 * 60_000;
/** Answers to a saved state that the same upload would get again: no such route, not this machine's task, refused, too large, over quota. */
const FINAL = [401, 403, 404, 409, 413, 429];
// The daemon's own git runs nothing of the repository's (hooks, monitor), and downloads nothing: submodules stay empty and LFS
// files stay pointers, so no step asks the network for a login.
const SAFE_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "submodule.recurse=false",
  "filter.lfs.smudge=",
  "filter.lfs.process=",
  "filter.lfs.required=false",
].flatMap((c) => ["-c", c]);

const failure = (code, message) => Object.assign(new Error(message), { code });
export const runPath = (template, { jobId, attempt }) => template.replace(":jobId", encodeURIComponent(jobId)).replace(":attempt", String(attempt));

export function createGit({ repo, api, tmp, log = () => {} }) {
  const copy = join(dirname(repo), "remote.git");
  let last = Promise.resolve();
  // one git operation at a time: a delivery after a tool step and the one at the end must not interleave
  const serial = (fn) => {
    const p = last.then(fn, fn);
    last = p.catch(() => {});
    return p;
  };

  const exec = (args, { signal, env, timeoutMs } = {}) =>
    run("git", args, { env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1", ...env }, signal, timeout: timeoutMs, maxBuffer: 1 << 26 });
  const git = async (dir, args, { signal } = {}) => (await exec(["-C", dir, ...SAFE_CONFIG, ...args], { signal })).stdout.trim();
  const revParse = (dir, rev) => git(dir, ["rev-parse", "-q", "--verify", `${rev}^{commit}`]).catch((e) => (e.code === 1 ? null : Promise.reject(e)));
  const isAncestor = (dir, a, b) => git(dir, ["merge-base", "--is-ancestor", a, b]).then(() => true, (e) => (e.code === 1 ? false : Promise.reject(e)));
  const tips = async (dir) => (await git(dir, ["for-each-ref", `--count=${HAVE_LIMIT}`, "--sort=-committerdate", "--format=%(objectname)"])).split("\n").filter(Boolean);

  async function scratch(name, fn) {
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    const file = join(tmp, `${name}-${process.pid}.bundle`);
    try {
      return await fn(file);
    } finally {
      await rm(file, { force: true });
    }
  }

  /** Ask the coordinator for the commits we lack and add them to `dir`. → the response, for its headers. */
  function download(dir, route, ids, have, signal, branch) {
    return scratch("base", async (file) => {
      const query = [];
      if (have.length) query.push(`have=${[...new Set(have)].slice(0, HAVE_LIMIT).join(",")}`);
      if (branch !== undefined) query.push(`branch=${encodeURIComponent(branch)}`);
      const res = await api(`${runPath(route, ids)}${query.length ? `?${query.join("&")}` : ""}`, { signal });
      if (res.status !== 204) {
        // a refusal of the asked branch is said in the server's words
        if (branch !== undefined && (res.status === 400 || res.status === 404)) throw failure("download", (await res.json()).error);
        if (!res.ok) throw failure("download", `the code could not be fetched (HTTP ${res.status})`);
        await pipeline(Readable.fromWeb(res.body), createWriteStream(file, { mode: 0o600 }), { signal });
        if ((await stat(file)).size) await git(dir, ["bundle", "unbundle", file], { signal });
      }
      return res;
    });
  }

  async function detachRemotes() {
    for (const name of (await git(repo, ["remote"])).split("\n").filter(Boolean)) {
      await git(repo, ["remote", "set-url", name, NO_ADDRESS]);
      await git(repo, ["config", "--unset-all", `remote.${name}.pushurl`]).catch((e) => (e.code === 5 ? null : Promise.reject(e)));
    }
  }

  /** An upload of one bundle and the head it holds. */
  async function put(route, ids, file, head, signal) {
    return api(runPath(route, ids), {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "content-length": String((await stat(file)).size), [HEAD_HEADER]: head },
      body: Readable.toWeb(createReadStream(file)),
      duplex: "half",
      signal,
    });
  }

  const markOf = (jobId, attempt) => `refs/manta/delivered/${createHash("sha256").update(jobId).digest("hex").slice(0, 16)}-${attempt}`;
  /** The branch tips of the copy `git_fetch` filled: the box sent them. */
  const fetchedTips = async () => (existsSync(copy) ? lines(copy, ["for-each-ref", "--format=%(objectname)", "refs/heads"]) : []);

  /** Is there code in the folder, from this round or an earlier one? */
  const hasCode = async () => existsSync(join(repo, ".git")) && Boolean(await revParse(repo, "HEAD"));

  async function keep({ jobId, attempt, baseSha, path = repo, signal }) {
    if (!existsSync(join(path, ".git")) || !(await revParse(path, "HEAD"))) return { kept: null }; // the code never came
    // half of an earlier save: sent as a new one it would take the whole one's place
    if (existsSync(join(path, ".git", HALF_RESTORED))) return { kept: null };
    // what the run's repository on the box holds: a bundle may build on these, and on nothing else
    const onBox = [];
    for (const rev of [baseSha, markOf(jobId, attempt)]) {
      const sha = await revParse(path, rev);
      if (sha) onBox.push(sha);
    }
    const saver = createSaveWork({ git: (args, opts) => exec([...SAFE_CONFIG, ...args], { ...opts, signal }), addTimeoutMs: SAVE_TIMEOUT_MS });
    const saved = await saver.saveAnyway({ worktree: path, taskId: jobId, savedAt: Date.now(), base: baseSha, have: [...onBox, ...(await fetchedTips())] });
    if (!saved) return { kept: null };
    const failed = (what, retry) => {
      log("warn", `what the task left could not be sent ${what}`);
      return { kept: null, failed: true, retry, ...(saved.left ? { left: saved.left } : {}) };
    };
    return scratch("kept", async (file) => {
      await git(path, ["bundle", "create", file, `${KEPT_REF_PREFIX}${jobId}`, ...onBox.map((sha) => `^${sha}`)], { signal });
      let res;
      try {
        res = await put(HTTP.kept, { jobId, attempt }, file, saved.sha, signal);
      } catch (e) {
        return failed(`(${e?.cause?.code ?? e?.name})`, true);
      }
      if (!res.ok) return failed(`(HTTP ${res.status})`, !FINAL.includes(res.status));
      // the box wrote its own commit of it: that is the one the result names, and the one a later round here is offered
      const { sha } = await res.json();
      await writeFile(holdsFile(path), sha);
      return { kept: { ...saved, sha } };
    });
  }

  const lines = async (dir, args) => (await git(dir, args)).split("\n").filter(Boolean);
  const detached = async (dir) => !(await git(dir, ["branch", "--show-current"]));

  /** The saved state this folder's files last were: the one applied here, or the one the box confirmed for it. */
  const holdsFile = (path) => join(path, ".git", "manta-saved");
  const savedHere = (path) => readFile(holdsFile(path), "utf8").catch((e) => (e.code === "ENOENT" ? null : Promise.reject(e)));

  const halfRestored = () => failure("half_restored", "the saved files were only partly put back in this folder and could not be undone; the task was not started");

  /** The files of the folder that are not as `tree` has them, read again from their content. */
  const differing = (tree) =>
    scratch("check", async (index) => {
      const at = async (...args) => (await exec(["-C", repo, ...SAFE_CONFIG, ...args], { env: { GIT_INDEX_FILE: index } })).stdout;
      await at("read-tree", tree);
      await at("update-index", "-q", "--refresh");
      return (await at("diff-files", "--name-only", "--ignore-submodules=all", "-z")).split("\0").filter(Boolean);
    });

  /**
   * Is the folder as `tree` has it, and nothing at `gone`? git can exit 0 after a file it could not unlink. `allowed`: the files that
   * already read as changed in the clean checkout (line endings the repository never normalised).
   */
  async function holds(tree, gone, allowed) {
    if ((await differing(tree)).some((p) => !allowed.has(p))) return false;
    for (const path of gone) {
      const found = await lstat(join(repo, path)).catch((e) => (e.code === "ENOENT" || e.code === "ENOTDIR" ? null : Promise.reject(e)));
      if (found && !found.isDirectory()) return false; // (a folder: the path became one, or was a submodule's)
    }
    return true;
  }

  /**
   * Lay a saved state over the fresh checkout of its HEAD, as `apply` of keptWork.mjs does on the box. → "applied", or "failed" with the
   * checkout clean again. Rejects ("half_restored") when it can't be made clean: the folder is then not used or saved again.
   */
  async function restore(sha, signal) {
    const marker = join(repo, ".git", HALF_RESTORED);
    const paths = async (...args) => (await git(repo, [...args, "-z"], { signal })).split("\0").filter(Boolean);
    const changed = (filter) => paths("diff-tree", "-r", "--no-renames", "--name-only", `--diff-filter=${filter}`, "HEAD", sha);
    const failed = (e) => {
      if (signal?.aborted) throw e;
      log("warn", `the saved work could not be applied: ${e?.stderr?.trim() || e?.message}`);
      return "failed";
    };
    let added;
    let deleted;
    let odd; // read as changed before anything was touched
    let untouched; // of those, what the save doesn't write
    try {
      const before = new Set(await paths("ls-files", "--others"));
      added = (await changed("A")).filter((p) => !before.has(p)); // what came with the machine stays
      deleted = await changed("D");
      odd = new Set(await differing("HEAD^{tree}"));
      const written = new Set(await changed("AMT"));
      untouched = new Set([...odd].filter((p) => !written.has(p)));
      await writeFile(marker, "");
    } catch (e) {
      return failed(e); // nothing was touched
    }
    let why = null;
    try {
      await git(repo, ["read-tree", "--reset", "-u", `${sha}^{tree}`], { signal });
      await git(repo, ["reset", "-q", `${sha}^2`, "--", "."], { signal });
      if (!(await holds(`${sha}^{tree}`, deleted, untouched))) throw new Error("git left files as they were");
    } catch (e) {
      why = e;
      try {
        // the new files first (a half-done read-tree leaves them untracked), then every tracked one as HEAD has it
        for (const path of added) {
          await rm(join(repo, path), { recursive: true, force: true }).catch((x) => (x.code === "ENOTDIR" ? null : Promise.reject(x)));
        }
        await git(repo, ["update-index", "-q", "--refresh"]); // or `reset --hard` rewrites files that are already right
        await git(repo, ["reset", "-q", "--hard", "HEAD"]);
        if (!(await holds("HEAD^{tree}", added, odd))) throw new Error("the folder still differs from its commit");
      } catch (x) {
        log("warn", `the saved work could not be applied (${why.stderr?.trim() || why.message}), nor undone: ${x.stderr?.trim() || x.message}`);
        throw halfRestored();
      }
    }
    await rm(marker);
    return why ? failed(why) : "applied";
  }

  async function checkout({ jobId, attempt, workdir, signal }) {
    const { source, branch, baseSha, kept } = workdir;
    if (source !== "bundle") throw failure("unsupported", `this worker only takes code as a bundle, not from "${source}"`);
    if (!SHA.test(baseSha ?? "")) throw failure("bad_request", "the base of the run is not a commit id");
    if (typeof branch !== "string" || branch.startsWith("-")) throw failure("bad_request", "the branch of the run is not a branch name");
    if (kept && !(SHA.test(kept.sha) && SHA.test(kept.head))) throw failure("bad_request", "the saved work of the run is not a commit id");
    if (!existsSync(join(repo, ".git"))) {
      await mkdir(repo, { recursive: true });
      await git(repo, ["init", "-q"]);
    }
    if (existsSync(join(repo, ".git", HALF_RESTORED))) throw halfRestored();
    await git(repo, ["check-ref-format", `refs/heads/${branch}`]).catch(() => Promise.reject(failure("bad_request", "the branch of the run is not a branch name")));
    await detachRemotes();
    // commits are made as the box makes them for this project
    for (const key of ["name", "email"]) {
      if (workdir.author) await git(repo, ["config", "--local", "--", `user.${key}`, workdir.author[key]]);
    }
    const tip = await revParse(repo, `refs/heads/${branch}`);
    const fetchBase = async () => download(repo, HTTP.base, { jobId, attempt }, await tips(repo), signal);
    if (!(await revParse(repo, baseSha))) {
      await fetchBase();
      if (!(await revParse(repo, baseSha))) throw failure("download", "the fetched code does not hold the run's base commit");
    } else if (kept && !tip && !(await revParse(repo, kept.sha))) {
      // the code is here already: a saved state that doesn't come is not worth the round
      await fetchBase().catch((e) => {
        if (signal?.aborted) throw e;
        log("warn", `the saved work could not be fetched: ${e?.message}`);
      });
    }
    // switching away from a detached HEAD an earlier round left would drop its commits out of sight: they get a branch
    const loose = tip && (await detached(repo)) ? await revParse(repo, "HEAD") : null;
    if (loose) await git(repo, ["branch", "-f", `manta-left-${loose.slice(0, 10)}`, loose]);
    if (!tip) await git(repo, ["checkout", "-q", "-b", branch, baseSha], { signal });
    else if (await isAncestor(repo, baseSha, tip)) await git(repo, ["checkout", "-q", branch], { signal }); // done before: keep what was made since
    else if (await isAncestor(repo, tip, baseSha)) {
      await git(repo, ["checkout", "-q", branch], { signal });
      await git(repo, ["merge", "-q", "--ff-only", baseSha], { signal });
    } else throw failure("rewritten", `branch ${branch} and the run's base have gone different ways; it is left as it is`);
    const done = { path: repo, baseSha };
    if (!kept) return done;
    // a round that worked here left the task's branch: it says nothing about which files the folder holds
    if (tip && (await savedHere(repo)) === kept.sha) return { ...done, restored: "there" };
    if ((await revParse(repo, "HEAD")) !== kept.head) return { ...done, restored: "moved" };
    if (tip || !(await revParse(repo, kept.sha))) return { ...done, restored: "failed" };
    const restored = await restore(kept.sha, signal);
    if (restored === "applied") await writeFile(holdsFile(repo), kept.sha);
    return { ...done, restored };
  }

  async function deliver({ jobId, attempt, path, branch, baseSha, signal }) {
    // the task's own branch, whatever the agent has checked out
    const own = `refs/heads/${branch}`;
    const headSha = await revParse(path, own);
    if (!headSha) throw failure("no_branch", `the task's branch ${branch} no longer exists; nothing was sent`);
    const mark = markOf(jobId, attempt);
    const sent = await revParse(path, mark);
    const commits = Number(await git(path, ["rev-list", "--count", `${baseSha}..${headSha}`]));
    const done = { headSha, commits, delivered: true };
    // Sent whenever the box is elsewhere, also with nothing after the base: the box publishes its own copy, never a commit dropped here.
    if (headSha === (sent ?? baseSha)) return done;
    return scratch("work", async (file) => {
      // with no commit after the base, the head commit alone
      await git(path, ["bundle", "create", file, own, commits ? `^${baseSha}` : `^${headSha}^@`], { signal });
      let res;
      try {
        res = await put(HTTP.work, { jobId, attempt }, file, headSha, signal);
      } catch (e) {
        log("warn", `the commits of ${branch} could not be sent: ${e?.cause?.code ?? e?.name}`);
        return { ...done, delivered: false };
      }
      if (res.status === 409) throw failure("refused", (await res.json()).error);
      if (!res.ok) {
        log("warn", `the commits of ${branch} could not be sent (HTTP ${res.status})`);
        return { ...done, delivered: false };
      }
      await git(path, ["update-ref", mark, headSha]);
      return done;
    });
  }

  /**
   * Per other local branch (and a detached HEAD): how many of its commits are in neither the task's branch nor anything fetched.
   * And how many stash entries there are: they are on no branch at all.
   */
  async function stranded({ path, branch, baseSha }) {
    const own = `refs/heads/${branch}`;
    const fetched = await fetchedTips();
    const have = [baseSha];
    for (const rev of [own, ...fetched]) {
      const sha = await revParse(path, rev); // null: the branch is gone, or the agent never took that commit in
      if (sha) have.push(sha);
    }
    const places = (await lines(path, ["for-each-ref", "--format=%(refname)", "refs/heads"])).filter((ref) => ref !== own).map((ref) => [ref, `branch ${ref.slice("refs/heads/".length)}`, []]);
    if (await detached(path)) places.push(["HEAD", "a detached HEAD", ["--branches"]]);
    const found = [];
    for (const [rev, name, also] of places) {
      const n = Number(await git(path, ["rev-list", "--count", rev, "--not", ...have, "--remotes", ...also]));
      if (n) found.push(`${n} commit${n === 1 ? "" : "s"} on ${name}`);
    }
    const stashed = (await lines(path, ["stash", "list", "--format=%H"])).length;
    if (stashed) found.push(`${stashed} stash ${stashed === 1 ? "entry" : "entries"}`);
    return found;
  }

  async function fetchCopy({ jobId, attempt, branch }) {
    if (!existsSync(join(copy, "HEAD"))) await git(dirname(repo), ["init", "-q", "--bare", copy]);
    await mkdir(join(copy, "objects", "info"), { recursive: true });
    await writeFile(join(copy, "objects", "info", "alternates"), `${join(repo, ".git", "objects")}\n`);
    const heads = async () => Object.fromEntries((await git(copy, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])).split("\n").filter(Boolean).map((l) => l.split(" ")));
    const before = await heads();
    const res = await download(copy, HTTP.latest, { jobId, attempt }, [...(await tips(repo)), ...(await tips(copy))], undefined, branch);
    // the branches move by what the server says, never by the bundle: main may have moved to a commit already here
    const refs = parseRefs(res.headers.get(REFS_HEADER));
    if (!refs) throw failure("download", "the server did not say where its branches are (no usable positions)");
    if (branch !== undefined && !refs.some((r) => r.ref === `refs/heads/${branch}`)) throw failure("download", `the server did not send branch ${branch}`);
    for (const { sha, ref } of refs) {
      if (!(await revParse(copy, sha))) throw failure("download", `the commit of ${ref} did not arrive`);
    }
    for (const { sha, ref } of refs) await git(copy, ["update-ref", ref, sha]);
    const after = await heads();
    const note = res.headers.get(BRANCH_DIFFERS_HEADER) ? { note: `${branch} differs between Manta's box and the forge: this is the box's.` } : {};
    return { ok: true, copyPath: copy, updated: Object.keys(after).filter((r) => before[r] !== after[r]).sort(), ...note };
  }

  return {
    checkout: (args) => serial(() => checkout(args)),
    deliver: (args) => serial(() => deliver(args)),
    stranded: (args) => serial(() => stranded(args)),
    hasCode: () => serial(hasCode),
    keep: (args) => serial(() => keep(args)),
    fetchCopy: (args) => serial(() => fetchCopy(args)),
  };
}
