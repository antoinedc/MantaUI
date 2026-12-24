// agentPublish.mjs — an agent publishes and fetches THROUGH MANTA (agent-isolation spec 2026-12-17, FR-015 / FR-016, US-7).
//
// Agent work runs as the box owner today and will run without the owner's git credentials once isolation is on (PRs B and C), so a push
// can't be done by the agent. Instead Manta does it, from a Manta-owned bare copy of the project's repository (never inside the folder the
// agent can write), under fixed rules:
//   - the branch is the session's CURRENT branch, read from the session's folder, never from the tool's input; a task on a machine has
//     no folder of its own here (the session's is the project's main checkout), so its branch comes from the task's record;
//   - it isn't the remote's default branch;
//   - it is new on the remote, or this route created it for this project earlier (the allow-list, recorded in `store`);
//   - the push is a fast-forward and there is something new;
//   - never a force, a tag or a deletion;
//   - never a change to CI configuration (CI_PATHS): CI runs a pushed branch's own workflow files with the repository's secrets (#113);
//   - never a secret in any commit it would send, deleted later or not (pushSecretScan.mjs, #521);
//   - the pull request it opens is a DRAFT, and only when the job may open pull requests.
// Fetch is the other half: Manta fetches the remote into the copy with the owner's credentials; the agent then fetches from the copy's
// path, which needs no credential.
//
// The copy shares objects with the project's repository (`objects/info/alternates`): no full clone, the box disk is the first limit.
// Every git command goes through the injected `git` runner (hardened: gitExec.mjs), and none runs with the agent's repository as its
// working directory except the reads that name the session's folder.
//
// createAgentPublisher(deps) → { publish({ sessionID, title?, body? }), fetch({ sessionID }), repositoryAt(directory) }
//   deps: git(args, { timeoutMs?, env? }) → { stdout }, copiesDir, store { read() → state, write(state) },
//         sessionDirectory(sessionID) → dir | null (the folder the branch is read from; the agent can write it),
//         projectDirectory?(sessionID) → dir | null (the project Manta knows the session belongs to: a job's launching folder; default: the session's folder),
//         machineBranch?(sessionID) → the branch of the session's task when it runs on a machine, else null,
//         jobAllowsPr(sessionID) → boolean (default: yes), allowLocalRemotes? (tests only: a remote that is a folder),
//         forge { findOpenPullRequest(target, head), createPullRequest(target, input) } (repo-addressed, forge/index.mjs),
//         scanner? (knowledge/secretScan.mjs), realpath?, now?, log?
// Every outcome is `{ ok: true, … }` or `{ ok: false, error, message }`; a refusal never throws.

import { createHash } from "node:crypto";
import { mkdir, realpath as fsRealpath, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createMutex } from "./jsonStore.mjs";
import { normalizeRemote } from "./knowledge/identity.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";
import { findSecretsInNewCommits, SecretCheckError } from "./pushSecretScan.mjs";

const NET_TIMEOUT_MS = 120_000;
const NET_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });
// Where the forges look for the CI configuration a pushed branch runs with secrets (spec 2026-12-19-agent-publish-ci-config, FR-102). Exact,
// case-sensitive paths: a folder entry also covers everything below it, and a link or file by that name. Adding a service is one line here.
const CI_PATHS = Object.freeze([
  ".github", ".gitlab-ci.yml", ".gitlab", ".gitea", ".forgejo", ".circleci", ".buildkite", ".woodpecker", ".woodpecker.yml", ".drone.yml", ".travis.yml",
  "Jenkinsfile", "azure-pipelines.yml", "bitbucket-pipelines.yml", "codemagic.yaml",
]);
const CI_PATHS_LISTED = 20; // the refusal names this many paths, then "…and N more"
const OUTCOME_CAP = 200; // refusals and outcomes kept for the weekly count; the oldest go first
const emptyState = () => ({ version: 1, projects: {}, outcomes: [] });

// what the agent is told, in the order of §7.2's error table; each says what to do next
const MESSAGES = Object.freeze({
  not_a_git_project: "This session's folder isn't a git repository, so there is nothing to publish.",
  detached_head: "The session's folder is on a detached HEAD. Check out a work branch (git switch -c <name>) and commit there first.",
  default_branch: (b) => `Manta won't push ${b}: agents can only push branches they created. Publish a new work branch instead.`,
  branch_not_owned: (b) => `Manta won't push ${b}: agents can only push branches they created. Publish a new work branch instead.`,
  not_fast_forward: (b) => `${b} on the remote has commits this branch doesn't contain. Fetch through Manta (git_fetch), rebase on it, then publish again. Manta never force-pushes.`,
  nothing_to_publish: (b) => `Nothing to publish: ${b} has no commits the remote doesn't already have. Commit your work first.`,
  no_remote: "This project has no remote Manta can publish to.",
  remote_changed: "This project's remote now points at a different repository than the one Manta published to before. Manta won't publish there; the owner decides.",
  repository_changed: "This folder's git repository is not the project's own repository. Manta won't publish from it; the owner decides.",
  ci_config_changed: (_b, paths) => `Manta won't publish changes to CI configuration (${paths}): CI runs a pushed branch's own configuration with the repository's secrets. Undo those changes to publish the rest, and tell the user which CI change you need; they push it themselves.`,
  ci_check_failed: (_b, detail) => `Manta couldn't check the branch for CI configuration changes, so it didn't push: ${detail}`,
  secret_found: (b, list) => `Manta didn't push ${b}: it found what looks like a secret in commits it would have sent (${list}). Deleting it in a later commit isn't enough: every commit is pushed. Don't push it another way and don't repeat the value; tell the user the commit and file, and they decide what to do.`,
  secret_check_failed: (_b, detail) => `Manta couldn't check the new commits for secrets, so it didn't push: ${detail}`,
  push_failed: (_b, detail) => `The push failed: ${detail}`,
  pr_failed: (b, detail) => `Pushed ${b}, but the draft pull request couldn't be opened: ${detail}`,
  fetch_failed: (_b, detail) => `Manta couldn't fetch the remote: ${detail}`,
});
const messageFor = (code, branch, detail) => {
  const m = MESSAGES[code];
  return typeof m === "function" ? m(branch, detail) : m;
};

/** git's own output with any credential written into an address removed (`https://user:token@host` → `https://host`). */
export function scrubCredentials(text) {
  return String(text ?? "").replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1");
}

const lastLines = (e) => scrubCredentials(String(e?.message ?? e)).split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 400);

/**
 * A remote address Manta will use: a forge-style https/ssh/git address or `user@host:path`. Never an option, a `helper::` transport, or a
 * folder on this box (an absolute path or `file://`): git's local transport runs the target repository's own hooks as the pusher, and
 * the agent can write such a folder (agent-isolation spec US-4). `allowLocal` is the tests' switch; production never passes it.
 */
export function isSafeRemoteUrl(url, { allowLocal = false } = {}) {
  if (typeof url !== "string") return false;
  const u = url.trim();
  if (!u || u.startsWith("-") || u.includes("::") || /[\r\n\0]/.test(u)) return false;
  if (u.startsWith("/")) return allowLocal;
  if (/^file:/i.test(u)) return allowLocal;
  return /^(https?|ssh|git):\/\//i.test(u) || /^[^@\s/]+@[^:\s/]+:(?!\/\/)\S+$/.test(u);
}

const canonicalIdOf = (url) => normalizeRemote(url)?.id ?? `url:${url}`;
const keyOf = (projectDir) => createHash("sha256").update(projectDir).digest("hex").slice(0, 16);
// Every call that reaches the remote switches git's file transport off: a remote that is (or redirects to) a local folder never runs
// that folder's hooks as Manta. The reads of the agent's own repository (a local fetch) don't use this.
const NET_CONFIG = Object.freeze(["-c", "protocol.file.allow=never"]);

/**
 * The Manta-owned bare copy at `copy`, created on first use: its objects shared with the repository at `commonDir` (no clone: the box
 * disk is the first limit), its remote `remoteUrl`, never repacked. Only Manta writes this repository's settings.
 */
export async function ensureBareCopy(git, { copiesDir, copy, commonDir, remoteUrl }) {
  await mkdir(copiesDir, { recursive: true, mode: 0o700 });
  if (!existsSync(join(copy, "HEAD"))) await git(["init", "--bare", "--quiet", copy]);
  await mkdir(join(copy, "objects", "info"), { recursive: true });
  await writeFile(join(copy, "objects", "info", "alternates"), `${join(commonDir, "objects")}\n`);
  const cfg = (k, v) => git(["--git-dir", copy, "config", k, v]);
  await cfg("remote.origin.url", remoteUrl);
  await cfg("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  await cfg("gc.auto", "0"); // a repack here would copy the shared objects into the copy
  await cfg("maintenance.auto", "false");
}

/** `{ defaultBranch, remoteSha, heads }` (heads: every branch's commit) from `ls-remote --symref origin HEAD refs/heads/*`. */
export function parseRemoteRefs(text, branch) {
  let defaultBranch = null;
  let remoteSha = null;
  const heads = [];
  for (const line of text.split("\n")) {
    const sym = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/.exec(line);
    if (sym) defaultBranch = sym[1];
    const ref = /^([0-9a-f]{40,64})\s+refs\/heads\/(\S+)$/.exec(line);
    if (ref) heads.push(ref[1]);
    if (ref && ref[2] === branch) remoteSha = ref[1];
  }
  return { defaultBranch, remoteSha, heads };
}

/** Every call that reaches a remote switches git's file transport off (see NET_CONFIG). */
export const REMOTE_CALL_CONFIG = NET_CONFIG;

export function createAgentPublisher({ git, copiesDir, store, sessionDirectory, projectDirectory = async () => null, machineBranch = async () => null, jobAllowsPr = async () => true, allowLocalRemotes = false, forge, scanner = createSecretScanner(), realpath = fsRealpath, now = Date.now, log = console.warn } = {}) {
  if (!git || !copiesDir || !store || !sessionDirectory || !forge) throw new Error("createAgentPublisher: git, copiesDir, store, sessionDirectory and forge are required");
  const locks = new Map();
  const serial = (key, fn) => {
    let m = locks.get(key);
    if (!m) locks.set(key, (m = createMutex()));
    return m.runExclusive(fn);
  };
  const out = async (args, opts) => String((await git(args, opts))?.stdout ?? "").trim();
  const fail = (error, branch, detail) => ({ ok: false, error, message: messageFor(error, branch, detail) });

  /**
   * The CI paths (CI_PATHS) in which `sha` differs from the newest commit of the default branch's own first-parent line that it contains (not
   * any merge base: a merged side branch can hold a workflow it added and removed again), or from the tip itself when it contains none. Run in
   * Manta's copy. Content, mode, type (file / link / folder), added and removed all count; the branch's commits in between don't (a push runs
   * the tip's workflows). Returns the paths as git prints them.
   */
  async function changedCiPaths(ctx, sha, defaultBranch) {
    const tip = `refs/remotes/origin/${defaultBranch}`;
    // the default branch's first-parent commits that `sha` lacks; the first parent of the oldest is the one to compare against.
    // No commit-graph: the copy would read the one in the shared objects, which the agent writes and could use to move that commit
    const missing = await gitCopy(ctx, ["-c", "core.commitGraph=false", "rev-list", "--first-parent", "--parents", tip, `^${sha}`]);
    const base = missing.split("\n").at(-1).split(" ")[1] ?? tip;
    // not `out`: its trim() would eat a leading space of the first path
    const raw = String((await git(["--git-dir", ctx.copy, "diff-tree", "-r", "--name-only", "-z", "--no-renames", base, sha, "--", ...CI_PATHS.map((p) => `:(literal)${p}`)]))?.stdout ?? "");
    return raw.split("\0").filter(Boolean);
  }

  async function record(entry) {
    try {
      const state = (await store.read()) ?? emptyState();
      state.outcomes = [...(state.outcomes ?? []), { at: now(), ...entry }].slice(-OUTCOME_CAP);
      await store.write(state);
    } catch (e) {
      // the count is for the owner's weekly look, never a reason to turn a finished push into a failure
      log("[agent-publish] couldn't record an outcome:", e?.message ?? e);
    }
  }

  /**
   * The project a session works in: Manta's own knowledge of it (a job's launching folder, else the session's folder) decides the pin's
   * key, the repository the objects are read from and the remote; the session's folder only supplies the branch, and must belong to
   * the same repository. A refusal is returned, not thrown. A task on a machine: `taskBranch` is the branch to publish, and the
   * session's folder is never read.
   */
  async function resolve(sessionID) {
    const known = typeof sessionID === "string" && sessionID;
    const taskBranch = known ? await machineBranch(sessionID) : null;
    if (taskBranch) {
      const projectDir = await projectDirectory(sessionID);
      return projectDir ? { ...(await resolveFolders(projectDir, projectDir)), taskBranch } : { refusal: fail("not_a_git_project") };
    }
    const dir = known ? await sessionDirectory(sessionID) : null;
    if (!dir) return { refusal: fail("not_a_git_project") };
    return resolveFolders(dir, (await projectDirectory(sessionID)) || dir);
  }

  async function resolveFolders(dir, projectDir) {
    const commonOf = async (d) => realpath(await out(["-C", d, "rev-parse", "--path-format=absolute", "--git-common-dir"]));
    let commonDir;
    let projectKey;
    try {
      commonDir = await commonOf(projectDir);
      projectKey = await realpath(projectDir);
      if (dir !== projectDir && (await commonOf(dir)) !== commonDir) return { refusal: fail("repository_changed") };
    } catch {
      return { refusal: fail("not_a_git_project") };
    }
    let remoteUrl = "";
    try {
      remoteUrl = await out(["-C", projectDir, "remote", "get-url", "origin"]);
    } catch {
      /* no origin */
    }
    if (!remoteUrl || !isSafeRemoteUrl(remoteUrl, { allowLocal: allowLocalRemotes })) return { refusal: fail("no_remote") };
    const key = keyOf(projectKey);
    return { dir, commonDir, remoteUrl, key, canonicalId: canonicalIdOf(remoteUrl), copy: join(copiesDir, `${key}.git`) };
  }

  const ensureCopy = (ctx) => ensureBareCopy(git, { copiesDir, ...ctx });

  /** Refuses (returns the refusal) when the project's remote is not the repository Manta first published to. Records the first. */
  async function checkRemote(ctx) {
    const state = (await store.read()) ?? emptyState();
    const known = state.projects?.[ctx.key];
    if (known && known.canonicalId !== ctx.canonicalId) return fail("remote_changed");
    if (!known) {
      state.projects = { ...(state.projects ?? {}), [ctx.key]: { canonicalId: ctx.canonicalId, owned: {} } };
      await store.write(state);
    }
    return null;
  }

  const gitCopy = (ctx, args, opts) => out(["--git-dir", ctx.copy, ...args], opts);
  const net = { timeoutMs: NET_TIMEOUT_MS, env: NET_ENV };
  // a call into the remote (never into the agent's repository): `git --git-dir <copy> -c protocol.file.allow=never <args>`
  const gitRemote = (ctx, args) => gitCopy(ctx, [...(allowLocalRemotes ? [] : NET_CONFIG), ...args], net);

  /** `parseRemoteRefs` of what the remote says now (one ls-remote), or throws. */
  async function remoteFacts(ctx, branch) {
    return parseRemoteRefs(await gitRemote(ctx, ["ls-remote", "--symref", "origin", "HEAD", "refs/heads/*"]), branch);
  }

  async function publishLocked({ sessionID, title, body }) {
    const ctx = await resolve(sessionID);
    if (ctx.refusal) return { result: ctx.refusal };
    let branch = ctx.taskBranch ?? "";
    if (branch) {
      // the machine's commits arrive on this ref: a task that made none has no branch here yet
      const refs = await out(["-C", ctx.dir, "for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]);
      if (!refs.split("\n").includes(`refs/heads/${branch}`)) return { result: fail("nothing_to_publish", branch), branch };
    } else {
      try {
        branch = await out(["-C", ctx.dir, "branch", "--show-current"]);
      } catch {
        return { result: fail("not_a_git_project") };
      }
      if (!branch) return { result: fail("detached_head") };
    }
    const remoteRefusal = await checkRemote(ctx);
    if (remoteRefusal) return { result: remoteRefusal, branch };
    await ensureCopy(ctx);

    let facts;
    try {
      facts = await remoteFacts(ctx, branch);
    } catch (e) {
      return { result: fail("fetch_failed", branch, lastLines(e)), branch };
    }
    const { defaultBranch, remoteSha, heads } = facts;
    if (!defaultBranch) return { result: fail("no_remote", branch), branch };
    if (branch === defaultBranch) return { result: fail("default_branch", branch), branch };
    const state = (await store.read()) ?? emptyState();
    const owned = state.projects?.[ctx.key]?.owned ?? {};
    if (remoteSha && !owned[branch]) return { result: fail("branch_not_owned", branch), branch };

    // the commit to publish: the branch's tip as the agent's repository has it, taken into the copy
    const agentRef = `refs/agent/${branch}`;
    let sha;
    try {
      await gitCopy(ctx, ["fetch", "--no-tags", "--quiet", ctx.commonDir, `+refs/heads/${branch}:${agentRef}`]);
      sha = await gitCopy(ctx, ["rev-parse", "--verify", agentRef]);
    } catch (e) {
      return { result: fail("not_a_git_project", branch, lastLines(e)), branch };
    }
    try {
      // (whether it is a fast-forward is the remote's call below: a push without `+` is refused otherwise)
      if (remoteSha === sha) return { result: fail("nothing_to_publish", branch), branch };
      // the default branch is fetched on every publish: the CI check below compares against it as it is now
      await gitRemote(ctx, ["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`]);
      if (!remoteSha) {
        const ahead = Number(await gitCopy(ctx, ["rev-list", "--count", sha, `^refs/remotes/origin/${defaultBranch}`]));
        if (!(ahead > 0)) return { result: fail("nothing_to_publish", branch), branch };
      }
    } catch (e) {
      return { result: fail("fetch_failed", branch, lastLines(e)), branch };
    }

    // #113: CI runs a pushed branch's own workflow files with the repository's secrets, so a branch that changes them is not pushed
    let ciPaths;
    try {
      ciPaths = await changedCiPaths(ctx, sha, defaultBranch);
    } catch (e) {
      return { result: fail("ci_check_failed", branch, lastLines(e)), branch };
    }
    const dropAgentRef = () => gitCopy(ctx, ["update-ref", "-d", agentRef]).catch((e) => log("[agent-publish] couldn't drop the temporary ref:", e?.message ?? e));
    if (ciPaths.length) {
      const listed = ciPaths.length > CI_PATHS_LISTED ? [...ciPaths.slice(0, CI_PATHS_LISTED), `…and ${ciPaths.length - CI_PATHS_LISTED} more`] : ciPaths;
      await dropAgentRef();
      return { result: { ...fail("ci_config_changed", branch, listed.join(", ")), paths: listed }, branch };
    }

    // #521: every commit that would be sent, against every branch the remote has now
    let secrets;
    try {
      secrets = await findSecretsInNewCommits({ git: (args) => gitCopy(ctx, args), sha, remoteShas: heads, scanner });
    } catch (e) {
      if (!(e instanceof SecretCheckError)) throw e;
      return { result: fail("secret_check_failed", branch, e.message), branch };
    }
    if (secrets.length) {
      await dropAgentRef();
      const list = secrets.map((s) => `${s.commit.slice(0, 10)} ${s.path}: ${s.rule}`).join("; ");
      return { result: fail("secret_found", branch, list), branch };
    }

    try {
      // `<sha>:refs/heads/<branch>` with no `+`: the remote refuses anything that is not a fast-forward
      await gitRemote(ctx, ["push", "--quiet", "origin", `${sha}:refs/heads/${branch}`]);
    } catch (e) {
      const detail = lastLines(e);
      return { result: /non-fast-forward|fetch first|\(rejected\)|! \[rejected\]/i.test(String(e?.message ?? e)) ? fail("not_fast_forward", branch) : fail("push_failed", branch, detail), branch };
    }
    const latest = (await store.read()) ?? emptyState();
    latest.projects = { ...(latest.projects ?? {}), [ctx.key]: { ...(latest.projects?.[ctx.key] ?? { canonicalId: ctx.canonicalId }), owned: { ...(latest.projects?.[ctx.key]?.owned ?? {}), [branch]: { sha, at: now() } } } };
    await store.write(latest);
    await dropAgentRef();

    const base = { ok: true, branch, pushed: true };
    if (!(await jobAllowsPr(sessionID))) {
      return { result: { ...base, pr: null, note: "pr_not_allowed", message: `Pushed ${branch}. This job may not open pull requests; the lead or you decide what ships.` }, branch };
    }
    const target = { remoteUrl: ctx.remoteUrl };
    const found = await forge.findOpenPullRequest(target, branch);
    if (!found.ok && (found.error === "not_connected" || found.error === "no_forge")) {
      return { result: { ...base, pr: null, note: found.error === "no_forge" ? "no_forge" : "no_forge_signin", message: `Pushed ${branch}. ${found.message}` }, branch };
    }
    if (!found.ok) return { result: fail("pr_failed", branch, found.message), branch };
    let pr = found.pr;
    if (!pr) {
      let subject = title;
      if (!subject) subject = await gitCopy(ctx, ["log", "-1", "--format=%s", sha]).catch(() => branch);
      const created = await forge.createPullRequest(target, { title: subject || branch, head: branch, base: defaultBranch, body: typeof body === "string" ? body : "", draft: true });
      if (!created.ok) return { result: fail("pr_failed", branch, created.message), branch };
      pr = created.pr;
    }
    return { result: { ...base, pr: { url: pr.url, number: pr.number, draft: pr.draft !== false } }, branch };
  }

  async function run(kind, sessionID, fn) {
    let key = "none";
    let branch = null;
    let result;
    try {
      const ctx = await resolve(sessionID);
      key = ctx.key ?? "none";
      const done = await serial(key, () => fn());
      result = done.result;
      branch = done.branch ?? null;
    } catch (e) {
      log(`[agent-${kind}] failed:`, e?.message ?? e);
      result = fail(kind === "publish" ? "push_failed" : "fetch_failed", null, lastLines(e));
    }
    await record({ sessionID, project: key, kind, branch, result: result.ok ? "ok" : result.error });
    return result;
  }

  async function fetchRemote({ sessionID }) {
    const ctx = await resolve(sessionID);
    if (ctx.refusal) return { result: ctx.refusal };
    const remoteRefusal = await checkRemote(ctx);
    if (remoteRefusal) return { result: remoteRefusal };
    await ensureCopy(ctx);
    const heads = async () => Object.fromEntries((await gitCopy(ctx, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"])).split("\n").filter(Boolean).map((l) => l.split(" ")));
    const before = await heads();
    try {
      await gitRemote(ctx, ["fetch", "--no-tags", "--quiet", "--prune", "origin", "+refs/heads/*:refs/heads/*"]);
    } catch (e) {
      return { result: fail("fetch_failed", null, lastLines(e)) };
    }
    const after = await heads();
    const updated = Object.keys(after).filter((r) => before[r] !== after[r]).sort();
    return { result: { ok: true, copyPath: ctx.copy, updated } };
  }

  /**
   * The pinned repository of the project in `directory`, for a merge through Manta (agentMerge.mjs): the same remote rules and the
   * same pin as a publish (a remote that now points elsewhere is refused). `{ ok: true, remoteUrl }` or `{ ok: false, error }`.
   */
  async function repositoryAt(directory) {
    const ctx = typeof directory === "string" && directory ? await resolveFolders(directory, directory) : { refusal: fail("not_a_git_project") };
    if (ctx.refusal) return { ok: false, error: ctx.refusal.error };
    return serial(ctx.key, async () => {
      const refusal = await checkRemote(ctx);
      return refusal ? { ok: false, error: refusal.error } : { ok: true, remoteUrl: ctx.remoteUrl };
    });
  }

  return {
    repositoryAt,
    publish: ({ sessionID, title, body }) => run("publish", sessionID, () => publishLocked({ sessionID, title, body })),
    fetch: ({ sessionID }) => run("fetch", sessionID, () => fetchRemote({ sessionID })),
  };
}
