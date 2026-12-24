// One snapshot per project: this box's release, pinned Node and OpenCode, the project cloned and installed, the worker service.
// No credential, and nothing running in it. Rebuilt when the lock file, the release or the recipe changes; the old one is deleted
// after the new one has started a machine.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { OPENCODE_V2_VERSION } from "../../../scripts/opencode-v2/version.mjs";
import { gitRun } from "../../server/gitExec.mjs";
import { hardenGitArgs } from "../../server/gitHardening.mjs";
import { ulid as newUlid } from "../../shared/workerProtocol/ids.mjs";
import { assertAffordable, destroyOwned, INTERNET } from "./machines.mjs";
import { book } from "./spend.mjs";

const IN = "/root/manta-in";
const ASSETS = new URL("../../../scripts/worker/snapshot/", import.meta.url);
const BUILD_SECONDS = 3600;
const PART_BYTES = 32 * 1048576;
/** Enough to run an agent. A project whose tests or builds run on the machine asks for more in its recipe. */
const DEFAULT_SIZE = { cpu: 2, memoryGiB: 4 };
const MIN_STORAGE_GIB = 32;
/** Smallest first: a machine can grow, never shrink. */
const BASES = [
  { snapshotId: "freestyle/ubuntu-sm", cpu: 2, memoryGiB: 4, storageGiB: 16 },
  { snapshotId: "freestyle/ubuntu", cpu: 4, memoryGiB: 8, storageGiB: 32 },
  { snapshotId: "freestyle/ubuntu-lg", cpu: 8, memoryGiB: 16, storageGiB: 64 },
];
const LOCK_FILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "go.sum", "uv.lock", "poetry.lock", "requirements.txt", "Gemfile.lock"];
const RELEASE_PATHS = ["src", "bin", "scripts", "docs/opencode-tools", "docs/opencode-plugins-v2", "package.json", "package-lock.json", "RELEASE.json"];

const sh = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const hash = (s) => createHash("sha256").update(s).digest("hex");
const slugPart = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 16).replace(/-$/, "") || "project";

export function createSnapshots({ client, state, box, releaseRoot, settings, prefix = "manta-", ttlSeconds, partBytes = PART_BYTES, git = gitRun, now = Date.now, ulid = newUlid, log = () => {} }) {
  const scope = { prefix, box };
  const owned = `${prefix}snap-${hash(box).slice(0, 8)}-`;
  const building = new Map(); // projectId → promise
  const out = async (dir, ...args) => (await git(["-C", dir, ...args], { timeoutMs: 300000 })).stdout.trim();

  async function releaseId(root) {
    const file = join(root, "RELEASE.json");
    const sha = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).git_sha : null;
    return sha || out(root, "rev-parse", "HEAD");
  }

  async function plan(projectId, { repoDir, ref }) {
    const recipe = settings().projects?.[projectId];
    if (!recipe?.setup) throw new Error(`project ${projectId} has no machine recipe (a setup command) in the settings`);
    const size = { cpu: recipe.cpu ?? DEFAULT_SIZE.cpu, memoryGiB: recipe.memoryGiB ?? DEFAULT_SIZE.memoryGiB };
    const fullRef = await out(repoDir, "rev-parse", "--symbolic-full-name", ref);
    if (!fullRef.startsWith("refs/")) throw new Error(`${ref} is not a branch of ${repoDir}`);
    const root = releaseRoot();
    const assets = ["provision.sh", "manta-worker.service"].map((n) => readFileSync(new URL(n, ASSETS)));
    const key = hash(JSON.stringify({ release: await releaseId(root), node: process.versions.node, opencode: OPENCODE_V2_VERSION, setup: recipe.setup, system: recipe.system || undefined, ...size, assets: assets.map(hash), locks: await out(repoDir, "ls-tree", fullRef, "--", ...LOCK_FILES) }));
    return { recipe, size, fullRef, root, assets, key, repoDir };
  }

  /** The project goes straight from git to the machine in parts: a big one (1 GB) fits neither one request nor this box's memory and disk. */
  async function sendProject(vmId, { repoDir, fullRef }) {
    const child = spawn("git", hardenGitArgs(["-C", repoDir, "bundle", "create", "-q", "-", fullRef]), { stdio: ["ignore", "pipe", "pipe"], signal: AbortSignal.timeout(BUILD_SECONDS * 1000) });
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d).slice(-1500)));
    const ended = new Promise((resolve, reject) => child.on("error", reject).on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git bundle failed with status ${code}: ${err}`)))));
    ended.catch(() => {}); // awaited below; a failed upload must not leave it unhandled
    let parts = 0;
    const send = (chunks) => client.writeFile(vmId, `${IN}/project.bundle.${String(parts++).padStart(5, "0")}`, Buffer.concat(chunks));
    try {
      let chunks = [];
      let size = 0;
      for await (const chunk of child.stdout) {
        chunks.push(chunk);
        size += chunk.length;
        if (size < partBytes) continue;
        await send(chunks);
        chunks = [];
        size = 0;
      }
      if (size) await send(chunks);
      await ended;
    } finally {
      child.kill();
    }
    await client.exec(vmId, `cd ${IN} && cat project.bundle.* >joined && rm project.bundle.* && mv joined project.bundle`, { timeoutMs: 300000 });
  }

  async function files({ recipe, root, assets }) {
    const dir = await mkdtemp(join(tmpdir(), "manta-snapshot-"));
    try {
      await promisify(execFile)("tar", ["-czf", join(dir, "release.tgz"), "-C", root, ...RELEASE_PATHS.filter((p) => existsSync(join(root, p)))], { timeout: 300000 });
      return { "provision.sh": assets[0], "manta-worker.service": assets[1], "setup.sh": Buffer.from(recipe.setup), ...(recipe.system ? { "system.sh": Buffer.from(recipe.system) } : {}), "release.tgz": await readFile(join(dir, "release.tgz")) };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function build(projectId, p) {
    const id = ulid().slice(-6).toLowerCase();
    const base = BASES.find((b) => p.size.cpu <= b.cpu && p.size.memoryGiB <= b.memoryGiB) ?? BASES.at(-1);
    const size = { cpu: Math.max(base.cpu, p.size.cpu), memoryGiB: Math.max(base.memoryGiB, p.size.memoryGiB), storageGiB: Math.max(base.storageGiB, MIN_STORAGE_GIB) };
    const rec = { projectId, slug: `${prefix}build-${ulid().slice(-12).toLowerCase()}`, snapshotSlug: `${owned}${slugPart(projectId)}-${p.key.slice(0, 8)}-${id}`, vmId: null, billing: { ...size, since: now(), maxRunSeconds: BUILD_SECONDS } };
    assertAffordable(state, rec.billing, settings().dailyUsd);
    state.data.builds[projectId] = rec;
    state.save();
    try {
      const upload = await files(p);
      const vm = await client.createVm({ slug: rec.slug, snapshotId: base.snapshotId, ttlSeconds: BUILD_SECONDS, autoDeleteSeconds: 0, metadata: { owner: "manta", box, run: `snapshot:${projectId}`.slice(0, 63) }, firewall: INTERNET });
      rec.vmId = vm.id;
      state.save();
      if (["cpu", "memoryGiB", "storageGiB"].some((k) => size[k] > base[k])) await client.resizeVm(vm.id, { cpu: size.cpu, memory: size.memoryGiB * 1024, storage: size.storageGiB * 1024 });
      await client.exec(vm.id, `mkdir -p ${IN}`);
      for (const [name, bytes] of Object.entries(upload)) await client.writeFile(vm.id, `${IN}/${name}`, bytes);
      await sendProject(vm.id, p);
      await client.exec(vm.id, `NODE_VERSION=${sh(process.versions.node)} BASE_REF=${sh(p.fullRef)} BRANCH=${sh(p.fullRef.replace(/^refs\/(heads|remotes\/[^/]+)\//, ""))} bash ${IN}/provision.sh 2>&1`, { timeoutMs: 1800000 });
      const snap = await client.snapshotVm(vm.id, { slug: rec.snapshotSlug, ...(ttlSeconds ? { ttlSeconds } : {}) });
      const entry = (state.data.snapshots[projectId] ??= { current: null, old: [] });
      if (entry.current) entry.old.push(entry.current);
      entry.current = { id: snap.id, slug: rec.snapshotSlug, key: p.key, ...size };
      state.save();
      return entry.current;
    } finally {
      await dropBuild(projectId).catch((e) => log("error", `builder machine of ${projectId} not deleted yet: ${e.message}`));
    }
  }

  /** The record stays until the machine is gone, so a failed delete is tried again. */
  async function dropBuild(projectId) {
    const rec = state.data.builds[projectId];
    await destroyOwned(client, rec.vmId ?? rec.slug, scope, log);
    book(state.data.days, rec.billing, now());
    delete state.data.builds[projectId];
    state.save();
  }

  async function removeSnapshot(snap) {
    if (!snap.slug.startsWith(owned)) return void log("error", `snapshot ${snap.id} is not this box's: not deleted`);
    await client.deleteSnapshot(snap.id);
  }

  async function ensure(projectId, source) {
    const p = await plan(projectId, source);
    // (looked up after the awaits above: two calls at once must end in one build)
    if (!building.has(projectId)) {
      const work = async () => {
        const current = state.data.snapshots[projectId]?.current;
        if (current?.key === p.key && (await client.listSnapshots()).some((s) => s.id === current.id)) return current;
        return build(projectId, p);
      };
      building.set(projectId, work().finally(() => building.delete(projectId)));
    }
    return building.get(projectId);
  }

  return {
    ensure,
    ready: (projectId) => state.data.snapshots[projectId]?.current ?? null,
    /** A machine started from `snapshotId`: if that is the newest, the ones before it go. */
    async started(projectId, snapshotId) {
      const entry = state.data.snapshots[projectId];
      if (entry?.current?.id !== snapshotId) return;
      for (const old of [...entry.old]) {
        await removeSnapshot(old);
        entry.old = entry.old.filter((s) => s.id !== old.id);
        state.save();
      }
    },
    /** What a dead process left: its builder machine, and a snapshot it never recorded. */
    async sweep() {
      for (const projectId of Object.keys(state.data.builds)) if (!building.has(projectId)) await dropBuild(projectId);
      const known = new Set(Object.values(state.data.snapshots).flatMap((e) => [e.current, ...e.old]).map((s) => s?.id));
      const listed = await client.listSnapshots();
      if (building.size) return; // one may be seconds away from being recorded
      for (const snap of listed) if (snap.slug.startsWith(owned) && !known.has(snap.id)) await removeSnapshot(snap);
    },
  };
}
