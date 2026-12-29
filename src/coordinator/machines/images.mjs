// One image per project: this box's release, pinned Node and OpenCode, the project cloned and installed, the worker service.
// No credential, and nothing running in it. Rebuilt when the lock file, the release or the recipe changes; the sweep deletes the old
// one once the new one is 10 minutes old, whether or not a task has started. A copy on a user's own server whose install failed is
// also made again, 6 hours later; one that found no room there is made again as soon as a workspace is free (`freed`); after a
// restart, at a launch.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers";
import { promisify } from "node:util";
import { OPENCODE_V2_VERSION } from "../../../scripts/opencode-v2/version.mjs";
import { gitRun } from "../../server/gitExec.mjs";
import { defaultBranchOf } from "../../server/jobBase.mjs";
import { createSecretScanner, defaultSecretValues } from "../../server/knowledge/secretScan.mjs";
import { ulid as newUlid } from "../../shared/workerProtocol/ids.mjs";
import { recipeOf } from "../runs/settings.mjs";
import { assertAffordable } from "./machines.mjs";
import { book } from "./spend.mjs";
import { commandScript, surveyCommands } from "../workers/commands.mjs";
import { addCost, ledgerOf } from "./usage.mjs";

const ASSETS = new URL("../../../scripts/worker/snapshot/", import.meta.url);
const BUILD_SECONDS = 3600;
/** A build that found the account full is not tried again sooner: every try uses up its allowance. */
const FULL_WAIT_MS = 3_600_000;
const FAILED_INSTALL_WAIT_MS = 6 * 3_600_000;
const NO_ROOM_WAIT_MS = 600_000;
/** How long a replaced copy stays. Longer than any launch takes, which may still be making its machine from it. */
const OLD_COPY_WAIT_MS = 10 * 60_000;
/** Enough to run an agent. A project whose tests or builds run on the machine asks for more in its recipe. */
export const DEFAULT_SIZE = { cpu: 2, memoryGiB: 4 };
const LOCK_FILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "go.sum", "uv.lock", "poetry.lock", "requirements.txt", "Gemfile.lock"];
const RELEASE_PATHS = ["src", "bin", "scripts", "docs/opencode-tools", "docs/opencode-plugins-v2", "package.json", "package-lock.json", "RELEASE.json"];

const hash = (s) => createHash("sha256").update(s).digest("hex");

/** What the box's own user may do that a sandbox's user is then given too: Docker, and `sudo` without a password. */
export async function boxRights(run = promisify(execFile)) {
  const may = (command, args, read) => run(command, args, { timeout: 10_000 }).then(read, () => false);
  return { docker: await may("id", ["-nG"], ({ stdout }) => stdout.split(/\s+/).includes("docker")), sudo: await may("sudo", ["-n", "true"], () => true) };
}

/** The user's commands that go into an image. Throws when the secrets can't be read: nothing leaves this box unchecked. */
export function boxCommands(home, machine = { values: defaultSecretValues, ready: async () => {} }) {
  const cache = new Map();
  return async () => {
    await machine.ready();
    return surveyCommands({ home, values: machine.values(), cache });
  };
}

/** Which release `root` is: the commit it was packed from. */
export async function releaseId(root, git = gitRun) {
  const file = join(root, "RELEASE.json");
  const sha = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).git_sha : null;
  return sha || (await git(["-C", root, "rev-parse", "HEAD"], { timeoutMs: 300000 })).stdout.trim();
}

/** What a machine or a server needs of the release at `root`, as a gzipped tar in `file` (its dependencies are installed there). */
export async function packRelease(root, file) {
  await promisify(execFile)("tar", ["-czf", file, "-C", root, ...RELEASE_PATHS.filter((p) => existsSync(join(root, p)))], { timeout: 300000 });
}

export function createImages({ provider, state, releaseRoot, settings, git = gitRun, now = Date.now, ulid = newUlid, log = () => {}, refused = () => {}, commands = async () => null, skills = null, rights = async () => ({}), rebuild = () => {} }) {
  const building = new Map(); // projectId → promise
  const fullAt = new Map(); // projectId → when its build found the account full
  const again = new Map(); // projectId → { copy, done }: its failed install being tried again, while `copy` still serves launches
  const noRoom = new Map(); // projectId → what to do once a workspace is free: its build found none
  let frees = 0; // how often one was freed
  const out = async (dir, ...args) => (await git(["-C", dir, ...args], { timeoutMs: 300000 })).stdout.trim();

  /**
   * For a detached HEAD: the remote's default branch as jobs find it (origin/HEAD, else asked of the remote); when neither says,
   * origin's main, else master. → its remote-tracking ref, or "" when this repository has none.
   */
  async function remoteDefault(repoDir) {
    const { branch } = await defaultBranchOf(git, repoDir, "origin");
    const names = (branch ? [branch] : ["main", "master"]).map((b) => `refs/remotes/origin/${b}`);
    const there = (await out(repoDir, "for-each-ref", "--format=%(refname)", ...names)).split("\n");
    return names.find((n) => there.includes(n)) ?? "";
  }

  async function plan(projectId, { repoDir, ref }) {
    const recipe = recipeOf(settings(), projectId);
    if (!recipe?.setup) throw new Error(`project ${projectId} has no machine recipe (a setup command) in the settings`);
    const size = { cpu: recipe.cpu ?? DEFAULT_SIZE.cpu, memoryGiB: recipe.memoryGiB ?? DEFAULT_SIZE.memoryGiB };
    const named = await out(repoDir, "rev-parse", "--symbolic-full-name", ref);
    const fullRef = named === "HEAD" ? await remoteDefault(repoDir) : named;
    if (!fullRef.startsWith("refs/")) throw new Error(`${ref} is not a branch of ${repoDir}`);
    const root = releaseRoot();
    const assets = ["provision.sh", "manta-worker.service"].map((n) => readFileSync(new URL(n, ASSETS)));
    const found = await commands();
    const personal = found && (found.npm.length || found.programs.length) ? { npm: found.npm, programs: found.programs } : null;
    // a user's own server never gets the box user's rights: they would open every other task on it
    const may = provider.setupOnly ? {} : await rights();
    const home = settings().home;
    // the first commit of the skills' history is in the key, not the newest: an edited skill rebuilds nothing, a withdrawn content does
    const snapshot = skills && (await skills.current());
    const key = hash(JSON.stringify({ skills: snapshot?.root, commands: personal && { npm: personal.npm, programs: personal.programs.map((p) => [p.folder, p.name, p.sha256]) }, docker: may.docker || undefined, sudo: may.sudo || undefined, home, repoDir, release: await releaseId(root, git), node: process.versions.node, opencode: OPENCODE_V2_VERSION, setup: recipe.setup, system: recipe.system || undefined, ...size, assets: assets.map(hash), locks: await out(repoDir, "ls-tree", fullRef, "--", ...LOCK_FILES) }));
    return { recipe, size, fullRef, root, assets, key, repoDir, personal, may, home, skills: snapshot?.commit };
  }

  async function files({ recipe, root, assets, personal, may, home, repoDir, skills: snapshot }) {
    // a user's own server has Manta's release already: the project's install is all it is sent
    const own = personal || snapshot ? { "commands.sh": Buffer.from(commandScript({ ...personal, skills: snapshot })) } : {};
    // where the box's paths are, so the machine has them too
    const paths = home ? { "box.json": Buffer.from(JSON.stringify({ home, project: repoDir, ...may })) } : {};
    if (provider.setupOnly) return { "setup.sh": Buffer.from(recipe.setup), ...own, ...paths };
    const dir = await mkdtemp(join(tmpdir(), "manta-snapshot-"));
    try {
      await packRelease(root, join(dir, "release.tgz"));
      return { "provision.sh": assets[0], "manta-worker.service": assets[1], "setup.sh": Buffer.from(recipe.setup), ...own, ...paths, ...(recipe.system ? { "system.sh": Buffer.from(recipe.system) } : {}), "release.tgz": await readFile(join(dir, "release.tgz")) };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** The programs that go into an image; the whole skills snapshot goes last, in the same way (`commands.sh` unpacks it). */
  async function withSkills(p, fn) {
    const programs = p.personal?.programs ?? [];
    if (!p.skills) return fn(programs);
    const dir = await mkdtemp(join(tmpdir(), "manta-skills-"));
    try {
      const real = join(dir, "skills.bundle");
      await skills.bundle(p.skills, null, real);
      const sum = createHash("sha256");
      for await (const chunk of createReadStream(real)) sum.update(chunk);
      return await fn([...programs, { name: "the skills", real, sha256: sum.digest("hex"), bytes: (await stat(real)).size }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function build(projectId, p) {
    const id = ulid().slice(-6).toLowerCase();
    const size = provider.sizes(p.size);
    const rec = { projectId, slug: provider.machineName("build", ulid()), snapshotSlug: provider.imageName(projectId, p.key, id), vmId: null, billing: { ...size, since: now(), maxRunSeconds: BUILD_SECONDS } };
    assertAffordable(state, rec.billing, settings().dailyUsd);
    state.data.builds[projectId] = rec;
    state.save();
    try {
      const upload = await files(p);
      const made = (vmId) => {
        rec.vmId = vmId;
        state.save();
      };
      const imageId = await withSkills(p, (programs) => provider.buildImage({ name: rec.slug, image: rec.snapshotSlug, size, limitMs: BUILD_SECONDS * 1000, project: { id: projectId, repoDir: p.repoDir, ref: p.fullRef }, files: upload, programs, made }));
      const entry = (state.data.snapshots[projectId] ??= { current: null, old: [] });
      if (entry.current) entry.old.push(entry.current);
      entry.current = { id: imageId, slug: rec.snapshotSlug, key: p.key, ...size, at: now() };
      state.save();
      return entry.current;
    } finally {
      await dropBuild(projectId).catch((e) => log("error", `builder machine of ${projectId} not deleted yet: ${e.message}`));
    }
  }

  /** The record stays until the machine is gone, so a failed delete is tried again. */
  async function dropBuild(projectId) {
    const rec = state.data.builds[projectId];
    await provider.remove(rec.vmId ?? rec.slug);
    book(state.data.days, rec.billing, now());
    addCost(ledgerOf(state.data, provider.usageId), rec.billing, now()); // cost, and no agent hours
    delete state.data.builds[projectId];
    state.save();
  }

  function retryNoRoom() {
    const due = [...noRoom.values()];
    noRoom.clear();
    for (const retry of due) retry();
  }

  /** `since`: `frees` when the try began: a workspace freed during it is not waited for. */
  function waitForRoom(projectId, since, retry) {
    noRoom.set(projectId, retry);
    // (after the refused try has been put away, here and by whoever asked for it)
    if (since !== frees) setImmediate(retryNoRoom);
  }

  /** In the background: no launch waits for it. */
  function tryAgain(projectId, p, copy) {
    // stamped before the try: one that ends in an error, or is cut by a restart, waits as long as one whose install fails again
    copy.at = now();
    state.save();
    const since = frees;
    const done = build(projectId, p)
      .catch((e) => {
        if (provider.refusal(e) === "full") fullAt.set(projectId, now());
        if (provider.refusal(e) === "busy") {
          copy.at = now() - FAILED_INSTALL_WAIT_MS + NO_ROOM_WAIT_MS;
          state.save();
          waitForRoom(projectId, since, () => {
            copy.at = now() - FAILED_INSTALL_WAIT_MS; // due at once
            state.save();
            rebuild(projectId, p.repoDir);
          });
        }
        refused(e);
        log("error", `project ${projectId}: its failed install is not tried again: ${e.message}`);
      })
      .finally(() => again.delete(projectId));
    again.set(projectId, { copy, done });
  }

  async function ensure(projectId, source) {
    const p = await plan(projectId, source);
    const trying = again.get(projectId);
    if (trying) {
      if (trying.copy.key === p.key) return trying.copy;
      await trying.done; // one builder for a project at a time
    }
    // (looked up after the awaits above: two calls at once must end in one build)
    if (!building.has(projectId)) {
      const work = async () => {
        const current = state.data.snapshots[projectId]?.current;
        const listed = current?.key === p.key && (await provider.images()).find((s) => s.id === current.id);
        if (listed) {
          if (listed.failed && now() - current.at >= FAILED_INSTALL_WAIT_MS) tryAgain(projectId, p, current);
          return current;
        }
        // (a plain error: a remembered refusal must not pause the account again)
        if (now() - fullAt.get(projectId) < FULL_WAIT_MS) throw new Error("the account was full at its last snapshot build: not tried again within the hour");
        const since = frees;
        return build(projectId, p).catch((e) => {
          if (provider.refusal(e) === "full") fullAt.set(projectId, now());
          if (provider.refusal(e) === "busy") waitForRoom(projectId, since, () => rebuild(projectId, p.repoDir));
          throw e;
        });
      };
      const told = work().catch((e) => {
        refused(e);
        throw e;
      });
      building.set(projectId, told.finally(() => building.delete(projectId)));
    }
    return building.get(projectId);
  }

  return {
    ensure,
    idle: () => building.size === 0 && again.size === 0,
    /** The key changed: what its account refused says nothing about the new one. */
    forget: () => fullAt.clear(),
    /** A workspace is free: the builds that found no room are asked for again. */
    freed() {
      frees++;
      retryNoRoom();
    },
    ready: (projectId) => state.data.snapshots[projectId]?.current ?? null,
    /** What a dead process left (its builder machine, a snapshot it never recorded), and the copies a newer one replaced. */
    async sweep() {
      for (const projectId of Object.keys(state.data.builds)) if (!building.has(projectId) && !again.has(projectId)) await dropBuild(projectId);
      for (const entry of Object.values(state.data.snapshots)) {
        // a replaced copy is only forgotten here: the loop below deletes it, and again at the next sweep if that fails
        // (an older record has no `at`: it is old enough)
        if (!entry.old.length || now() - (entry.current.at ?? 0) < OLD_COPY_WAIT_MS) continue;
        entry.old = [];
        state.save();
      }
      const known = new Set(Object.values(state.data.snapshots).flatMap((e) => [e.current, ...e.old]).map((s) => s?.id));
      const listed = await provider.images();
      if (building.size || again.size) return; // one may be seconds away from being recorded
      for (const image of listed) if (image.ours && !known.has(image.id)) await provider.dropImage({ id: image.id, slug: image.name });
    },
  };
}
