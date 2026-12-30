// Code to and from a machine, as git bundles (HTTP.base, HTTP.work). A machine has no login and no path into the repository: what it
// uploads is opened in a throwaway repository that only borrows the box's objects, checked there (object format, one head, history shared
// with the run's base, nobody else's commits on the branch), and only then moves ONE ref, the run's own branch, by compare-and-set. That
// branch follows the machine's, also when the machine rewrote its history.
// What the task left in no commit of that branch (HTTP.kept) goes the same way, to a reference of the box: `refs/manta/kept/<jobId>`.
// Every git command is the server's hardened runner (no hook, argv never parsed by a shell) in a child process.
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGitRunner } from "../../server/gitExec.mjs";
import { statePath } from "../../shared/paths.mjs";
import { KEPT_REF_PREFIX } from "../../shared/saveWork.mjs";

export const MAX_BUNDLE_BYTES = 200 * 1048576;
/** Of the objects an upload brings, once unpacked: a small bundle can hold a huge file. */
export const MAX_UNPACKED_BYTES = 1024 * 1048576;
const FORGE_EVERY_MS = 60_000;
const GIT_TIMEOUT_MS = 5 * 60_000;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SAFE_TRANSFER = ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always", "-c", "fetch.fsckObjects=true"];

export class BundleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const refuse = (status, message) => {
  throw new BundleError(status, message);
};

/** A pipeline step that stops an upload over `max` bytes; `seen(n)` is told how many came. */
export const capped = (max, seen = () => {}) =>
  async function* (source) {
    let bytes = 0;
    for await (const chunk of source) {
      seen((bytes += chunk.length));
      if (bytes > max) refuse(413, "The upload is over the size limit.");
      yield chunk;
    }
  };

/** The header of a bundle file: its heads. Read from the file, never more than 64 KiB of it. */
async function bundleHeads(file) {
  const h = await open(file, "r");
  try {
    const buf = Buffer.alloc(65536);
    const { bytesRead } = await h.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString("latin1");
    const end = text.indexOf("\n\n");
    const [signature, ...lines] = text.slice(0, Math.max(end, 0)).split("\n");
    if (end < 0 || !/^# v[23] git bundle$/.test(signature)) refuse(400, "That upload is not a complete git bundle.");
    const heads = [];
    for (const line of lines) {
      if (line.startsWith("-") || /^@object-format=sha(1|256)$/.test(line)) continue;
      const [sha, ref, ...rest] = line.split(" ");
      if (!SHA.test(sha) || !ref || rest.length) refuse(400, "That bundle's header is not one this server reads.");
      heads.push({ sha, ref });
    }
    return heads;
  } finally {
    await h.close();
  }
}

export function createBundles({ store, repoDir, git = createGitRunner({ defaultTimeoutMs: GIT_TIMEOUT_MS }), tmpRoot = () => statePath("coordinator-tmp"), maxBytes = MAX_BUNDLE_BYTES, maxUnpackedBytes = MAX_UNPACKED_BYTES, maxParallel = 3, fetchForge, now = Date.now, log = () => {} }) {
  const out = async (dir, ...args) => (await git(["-C", dir, ...args])).stdout.trim();
  /** → the command's answer, or null when git says no. */
  const tryOut = async (dir, ...args) => {
    try {
      return await out(dir, ...args);
    } catch {
      return null;
    }
  };
  const isAncestor = async (dir, a, b) => (await tryOut(dir, "merge-base", "--is-ancestor", a, b)) !== null;

  /** A project folder a task can run from: refused before any machine exists otherwise. */
  async function checkProject(dir) {
    const head = typeof dir === "string" && isAbsolute(dir) ? await tryOut(dir, "rev-parse", "--verify", "--quiet", "HEAD^{commit}") : null;
    if (!head) refuse(409, "This project's folder isn't a git repository with a commit, so its task can't run on a machine.");
    return { headSha: head };
  }

  // A few transfers in flight per run; the git work itself is one at a time per run and a few in the whole server. A slow machine holds
  // only its own run's places: nothing of the server's turn is spent while bytes are on the wire.
  const inFlight = new Map();
  async function admit(key, fn) {
    const n = inFlight.get(key) ?? 0;
    if (n >= 3) refuse(429, "Too many transfers at once; try again shortly.");
    inFlight.set(key, n + 1);
    try {
      return await fn();
    } finally {
      if (inFlight.get(key) === 1) inFlight.delete(key);
      else inFlight.set(key, inFlight.get(key) - 1);
    }
  }
  const tails = new Map();
  let free = maxParallel;
  const waiting = [];
  async function inTurn(key, fn) {
    const job = (tails.get(key) ?? Promise.resolve()).then(async () => {
      if (free > 0) free -= 1;
      else await new Promise((r) => waiting.push(r));
      try {
        return await fn();
      } finally {
        if (waiting.length) waiting.shift()();
        else free += 1;
      }
    });
    const tail = job.catch(() => {});
    tails.set(key, tail);
    void tail.then(() => tails.get(key) === tail && tails.delete(key));
    return job;
  }

  function plan(run) {
    const { branch, baseSha } = run.params.workdir ?? {};
    const dir = repoDir(run);
    if (!dir || !SHA.test(baseSha ?? "") || typeof branch !== "string" || !branch || branch.startsWith("-")) refuse(409, "This task has no code to transfer.");
    return { dir, branch, baseSha, ref: `refs/heads/${branch}` };
  }

  async function scratch(fn) {
    const root = tmpRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(root, "bundle-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** A bare repository that reads the box's objects and writes only into itself. */
  async function quarantine(dir, repo, ...others) {
    const q = join(dir, "q.git");
    const format = await out(repo, "rev-parse", "--show-object-format");
    await git(["init", "--quiet", "--bare", `--object-format=${format}`, q]);
    const lent = [];
    for (const from of [repo, ...others]) lent.push(join(resolve(from, await out(from, "rev-parse", "--git-common-dir")), "objects"));
    await writeFile(join(q, "objects", "info", "alternates"), `${lent.join("\n")}\n`);
    return q;
  }

  /** The size of what `q` itself holds (its borrowed objects put aside for the count). */
  async function unpackedBytes(q) {
    const alternates = join(q, "objects", "info", "alternates");
    await rename(alternates, `${alternates}.aside`);
    try {
      const sizes = await out(q, "cat-file", "--batch-all-objects", "--unordered", "--batch-check=%(objectsize)");
      return sizes.split("\n").reduce((n, s) => n + Number(s), 0);
    } catch {
      return Infinity; // too many objects even to list
    } finally {
      await rename(`${alternates}.aside`, alternates);
    }
  }

  /** Build a bundle in turn (`make(dir)` → file, or null when nothing is missing), then stream it from the open file. */
  async function offer(run, send, make) {
    return admit(run.key, async () => {
      const bundle = await inTurn(run.key, () =>
        scratch(async (dir) => {
          const file = await make(dir);
          return file && open(file, "r"); // stays readable after the scratch folder is gone
        }),
      );
      if (!bundle) return false;
      try {
        const { size } = await bundle.stat();
        await send(bundle.createReadStream({ autoClose: false }), size);
      } finally {
        await bundle.close();
      }
      return true;
    });
  }

  async function write(q, dir, refs, exclude) {
    const file = join(dir, "out.bundle");
    await git(["-C", q, "bundle", "create", "--quiet", file, ...refs, ...exclude]);
    return file;
  }

  /** Those of `have` that are commits `q` knows. */
  async function known(q, have) {
    const found = [];
    for (const sha of have.filter((s) => SHA.test(s)).slice(0, 64)) if ((await tryOut(q, "cat-file", "-e", `${sha}^{commit}`)) !== null) found.push(sha);
    return found;
  }
  const covered = async (q, tip, have) => {
    for (const sha of have) if (await isAncestor(q, tip, sha)) return true;
    return false;
  };

  /**
   * The bundle that brings a clone holding `have` up to the run's base, with the saved work the run starts with (`workdir.kept`, the box's
   * own word) when the box still has it; `send(stream, size)` sends it. → false: nothing is missing.
   */
  async function base(run, have, send) {
    const { dir: repo, branch, baseSha, ref } = plan(run);
    const kept = run.params.workdir.kept?.sha;
    return offer(run, send, async (dir) => {
      await git(["check-ref-format", "--branch", branch]);
      const q = await quarantine(dir, repo);
      const held = await known(q, have);
      const refs = [];
      if (!(await covered(q, baseSha, held))) {
        await git(["-C", q, "update-ref", ref, baseSha]);
        refs.push(ref);
      }
      if (SHA.test(kept ?? "") && (await tryOut(q, "cat-file", "-e", `${kept}^{commit}`)) !== null && !(await covered(q, kept, held))) {
        await git(["-C", q, "update-ref", "refs/quarantine/restore", kept]);
        refs.push("refs/quarantine/restore");
      }
      return refs.length ? write(q, dir, refs, held.map((sha) => `^${sha}`)) : null;
    });
  }

  // one fetch of the forge a minute per project, shared by every task that asks in it
  const fetched = new Map();
  function forge(repo) {
    const last = fetched.get(repo);
    if (last && now() - last.at < FORGE_EVERY_MS) return last.answer;
    const answer = Promise.resolve().then(() => fetchForge(repo));
    answer.catch(() => {});
    fetched.set(repo, { at: now(), answer });
    return answer;
  }

  /** A name the agent gave: a branch's, never an option, a revision expression or a full ref. */
  async function checkBranch(name) {
    // (without `--branch`, which would expand `@{-1}`)
    if (name.startsWith("-") || name.startsWith("refs/") || (await tryOut(".", "check-ref-format", `refs/heads/${name}`)) === null) refuse(400, `"${name}" isn't a branch name.`);
  }

  /**
   * `positions([{ sha, ref }], differs)` is told where the branches are before anything is sent, also when nothing is missing.
   * The default branch as the forge has it now, and this run's branch, for a clone holding `have`; with `branch`, that branch of the
   * project too: the box's tip, else the forge's (`differs`: both have it, apart). Every ref is always in it: a tip the clone already
   * has is sent as that one commit, so that it learns where the branch stands. → false: the clone has all the tips.
   */
  async function latest(run, have, send, positions, branch = null) {
    const { dir: repo, ref } = plan(run);
    if (branch !== null) await checkBranch(branch);
    let copy;
    try {
      copy = await forge(repo);
    } catch (e) {
      log("warn", `run ${run.key}: the forge could not be fetched: ${e?.message ?? e}`);
      refuse(503, "The server could not fetch the forge; try again later.");
    }
    return offer(run, send, async (dir) => {
      const main = `refs/heads/${copy.branch}`;
      const tips = new Map();
      const tip = (from, name) => tryOut(from, "rev-parse", "--verify", "--quiet", `${name}^{commit}`);
      for (const [name, from] of [[main, copy.repo], [ref, repo]]) {
        const sha = await tip(from, name);
        if (sha) tips.set(name, sha);
      }
      if (!tips.has(main)) refuse(503, "The server's copy of the forge has no default branch.");
      let differs = false;
      // (the default branch and the run's own are in it already: the box's local copy of the default branch may be old)
      if (branch !== null && ![main, ref].includes(`refs/heads/${branch}`)) {
        const name = `refs/heads/${branch}`;
        const [ours, theirs] = [await tip(repo, name), await tip(copy.repo, name)];
        if (!ours && !theirs) refuse(404, `There is no branch "${branch}" in this project, on Manta's box or the forge.`);
        differs = Boolean(ours && theirs && ours !== theirs);
        tips.set(name, ours ?? theirs);
      }
      positions([...tips].map(([name, sha]) => ({ sha, ref: name })), differs);
      const q = await quarantine(dir, repo, copy.repo);
      for (const [name, sha] of tips) await git(["-C", q, "update-ref", name, sha]);
      let held = await known(q, have);
      let missing = false;
      const without = [];
      for (const tip of tips.values()) {
        if (await covered(q, tip, held)) without.push(tip);
        else missing = true;
      }
      if (!missing) return null;
      // an excluded commit takes its ref out of a bundle: what contains a tip is replaced by that tip's parents
      for (const tip of without) {
        const holding = [];
        for (const sha of held) if (await isAncestor(q, tip, sha)) holding.push(sha);
        held = held.filter((sha) => !holding.includes(sha));
      }
      return write(q, dir, [...tips.keys()], [...held.map((sha) => `^${sha}`), ...without.map((tip) => `^${tip}^@`)]);
    });
  }

  /** May the run's branch be moved at all? Never the default branch, never one somebody has checked out, never a ref that points elsewhere. */
  async function guardBranch(repo, branch, ref) {
    if ((await tryOut(repo, "check-ref-format", "--branch", branch)) === null) refuse(409, "That branch name can't be used.");
    const remote = await tryOut(repo, "symbolic-ref", "-q", "refs/remotes/origin/HEAD");
    const defaults = ["main", "master", remote?.replace("refs/remotes/origin/", ""), await tryOut(repo, "config", "init.defaultBranch")];
    if (defaults.some((d) => d && d.toLowerCase() === branch.toLowerCase())) refuse(409, "A task never moves the default branch.");
    const worktrees = await out(repo, "worktree", "list", "--porcelain");
    if (worktrees.split("\n").includes(`branch ${ref}`)) refuse(409, "The task's branch is checked out on this box; it is not moved under somebody's feet.");
    if ((await tryOut(repo, "symbolic-ref", "-q", ref)) !== null) refuse(409, "The task's branch points at another ref; it is not moved.");
  }

  /** The upload written to a file in `dir`: at most `max` bytes, and `count(bytes)` is told how many came. */
  async function upload(dir, stream, max, count) {
    const file = join(dir, "work.bundle");
    let bytes = 0;
    await pipeline(stream, capped(max, (n) => (bytes = n)), createWriteStream(file, { mode: 0o600 }))
      .catch((e) => (e instanceof BundleError ? Promise.reject(e) : refuse(400, "The upload was cut off.")))
      .finally(() => count(bytes));
    return file;
  }

  /** The one ref of a bundle file, taken into a quarantine as `refs/quarantine/head` and checked there. → { q, fetch } */
  async function unpack(dir, repo, file, head, ref) {
    const q = await quarantine(dir, repo);
    const fetch = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules"];
    // big files are streamed to disk, never held in memory
    if ((await tryOut(q, ...SAFE_TRANSFER, "-c", "core.bigFileThreshold=8m", ...fetch, file, `${ref}:refs/quarantine/head`)) === null) refuse(400, "The bundle is incomplete or damaged.");
    if ((await unpackedBytes(q)) > maxUnpackedBytes) refuse(413, "The upload is too large once unpacked.");
    if ((await out(q, "cat-file", "-t", "refs/quarantine/head")) !== "commit" || (await out(q, "rev-parse", "refs/quarantine/head")) !== head) refuse(409, "The bundle's head is not that commit.");
    return { q, fetch };
  }

  /** The objects of `q` into the project, under no ref: the check of every object runs again as they arrive. */
  async function takeIn(repo, q, fetch, name = "refs/quarantine/head") {
    if ((await tryOut(repo, ...SAFE_TRANSFER, ...fetch, "--no-write-fetch-head", "--no-auto-maintenance", q, name)) === null)
      refuse(400, "These commits hold objects git refuses (a damaged or unsafe object).");
  }

  /**
   * Keep what a task left in no commit of its branch: one commit shaped like a stash (saveWork.mjs), checked like delivered work. The
   * box names the reference and writes the last commit itself, with its own clock: the 30 days are counted from that date, and a
   * machine's is not trusted. → { sha }. `room` is what the attempt may still send. `over`: the only state the reference may be moved
   * from ("" = none); without it, whatever is there when the upload is in.
   */
  async function keep(jobId, run, stream, head, stillHolds, count = () => {}, room = Infinity, over = undefined) {
    const { dir: repo, baseSha } = plan(run);
    if (!SHA.test(head ?? "")) refuse(400, "The upload must name its head commit.");
    const ref = `${KEPT_REF_PREFIX}${jobId}`;
    if ((await tryOut(repo, "check-ref-format", ref)) === null) refuse(409, "This task's work can't be given a reference.");
    return admit(run.key, () =>
      scratch(async (dir) => {
        const file = await upload(dir, stream, Math.min(maxBytes, room), count);
        return inTurn(run.key, async () => {
          const heads = await bundleHeads(file);
          if (heads.length !== 1 || heads[0].ref !== ref || heads[0].sha !== head) refuse(409, "The bundle must hold exactly the task's saved work at the named head.");
          const { q, fetch } = await unpack(dir, repo, file, head, ref);
          const [, ...parents] = (await out(q, "rev-list", "--parents", "-n", "1", head)).split(" ");
          if (parents.length !== 2 || !(await isAncestor(q, parents[0], parents[1]))) refuse(409, "That is not a saved state of a folder.");
          if ((await tryOut(q, "merge-base", baseSha, parents[0])) === null) refuse(409, "These commits share no history with the commit the task started from.");
          // Everything is made and compared in the quarantine: an upload refused here leaves nothing in the project.
          const named = /^branch: (.+)$/m.exec(await out(q, "log", "-1", "--format=%B", head))?.[1];
          const branch = named && !named.startsWith("-") && (await tryOut(q, "check-ref-format", `refs/heads/${named}`)) !== null ? named : "HEAD";
          const date = `@${Math.floor(now() / 1000)} +0000`;
          const env = { GIT_AUTHOR_NAME: "Manta", GIT_AUTHOR_EMAIL: "manta@localhost", GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: "Manta", GIT_COMMITTER_EMAIL: "manta@localhost", GIT_COMMITTER_DATE: date };
          const args = ["commit-tree", `${head}^{tree}`, "-p", parents[0], "-p", parents[1], "-m", `unsaved work of task ${jobId}\n\nbranch: ${branch}\nfrom: machine`];
          const sha = (await git(["-C", q, ...args], { env })).stdout.trim();
          await git(["-C", q, "update-ref", "refs/quarantine/kept", sha]);
          const old = await tryOut(repo, "rev-parse", "--verify", "--quiet", ref);
          if (over !== undefined && (old ?? "") !== over) refuse(409, "The task's saved work changed while this was on its way.");
          // an earlier state that differs stays under a name of its own; the same one sent again does not
          const shape = async (commit) => out(q, "rev-parse", `${commit}^{tree}`, `${commit}^1`, `${commit}^2^{tree}`, `${commit}^2^@`);
          const differs = old && (await shape(old)) !== (await shape(sha));

          const stillMine = () => {
            if (!stillHolds()) refuse(403, "This machine no longer holds that task.");
          };
          stillMine();
          await takeIn(repo, q, fetch, "refs/quarantine/kept");
          if (differs) await out(repo, "update-ref", `${ref}.${old.slice(0, 12)}`, old);
          stillMine();
          const moved = await tryOut(repo, "update-ref", "--no-deref", ref, sha, old ?? "0".repeat(sha.length));
          if (moved === null) refuse(409, "The task's saved work changed while this was on its way.");
          store.tx(() => store.putDelivered(`kept:${run.key}`, sha));
          log("info", `run ${run.key}: what the task left is saved`);
          return { sha };
        });
      }),
    );
  }

  /**
   * Take the run's new commits. `stream` is the upload, `head` the commit the machine says it is at, `stillHolds` is asked again right
   * before the branch moves. → { headSha, commits }; `count(bytes)` is told what was uploaded.
   */
  async function receive(run, stream, head, stillHolds, count = () => {}) {
    const { dir: repo, branch, baseSha, ref } = plan(run);
    if (!SHA.test(head ?? "")) refuse(400, "The upload must name its head commit.");
    return admit(run.key, () =>
      scratch(async (dir) => {
        const file = await upload(dir, stream, maxBytes, count);
        return inTurn(run.key, () => apply(dir, file));
      }),
    );

    async function apply(dir, file) {
      const heads = await bundleHeads(file);
      if (heads.length !== 1 || ![ref, "HEAD"].includes(heads[0].ref) || heads[0].sha !== head) refuse(409, "The bundle must hold exactly the task's own branch at the named head.");
      const { q, fetch } = await unpack(dir, repo, file, head, heads[0].ref);

      if ((await tryOut(q, "merge-base", baseSha, head)) === null) refuse(409, "These commits share no history with the commit the task started from.");
      // The machine may have rewritten its history: a tip this run started from or delivered is replaced. Any other holds somebody else's commits.
      const current = await tryOut(repo, "rev-parse", "--verify", "--quiet", ref);
      if (current && current !== baseSha && current !== store.getDelivered(run.key) && !(await isAncestor(q, current, head))) refuse(409, "The task's branch has commits these don't contain.");
      await guardBranch(repo, branch, ref);
      await takeIn(repo, q, fetch);
      if (!stillHolds()) refuse(403, "This machine no longer holds that task.");
      if (current !== head) {
        const moved = await tryOut(repo, "update-ref", "--no-deref", "-m", "manta: delivered by the task's machine", ref, head, current ?? "0".repeat(head.length));
        if (moved === null) refuse(409, "The task's branch changed while the commits were on their way.");
      }
      store.tx(() => store.putDelivered(run.key, head));
      const commits = Number(await out(repo, "rev-list", "--count", `${baseSha}..${head}`));
      log("info", `run ${run.key}: ${commits} commit(s) delivered`);
      return { headSha: head, commits };
    }
  }

  return { base, latest, receive, keep, checkProject };
}
