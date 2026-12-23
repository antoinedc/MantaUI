#!/usr/bin/env node
// The undo-copy GC (src/server/snapshotGc.mjs) against stores made by the REAL pinned OpenCode V2, with its real loaded-location list and its real
// undo (session revert). A scripted stand-in for the model; no API spend.
//
//   node scripts/opencode-v2/snapshot-gc.e2e.mjs
//
// SAFETY: sandbox only (sandbox.mjs: own port, random password, own HOME/XDG). The live opencode and its snapshot folder are never touched.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureBinary } from "./fetch-binary.mjs";
import { startSandbox } from "./sandbox.mjs";
import { sandboxApi } from "./sandbox-turn.mjs";
import { startMockAnthropic } from "./mock-anthropic.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ ok: !!ok });
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${!ok && detail ? `\n       ${String(detail).slice(0, 900)}` : ""}`);
};
const j = (v) => JSON.stringify(v);

const mock = await startMockAnthropic();
let sb;
try {
  sb = await startSandbox({
    binary: await ensureBinary({ log: (m) => console.log(`[binary] ${m}`) }),
    config: { provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" } },
    env: { ANTHROPIC_API_KEY: "mock" },
  });
  process.env.MANTA_OPENCODE_PASSWORD = sb.password;
  const oc = await import("../../src/server/opencode.mjs");
  oc._setApiBase(sb.url);
  const { listLoadedLocationDirs } = await import("../../src/server/opencodeAdmin.mjs");
  const { sweepSnapshotStores } = await import("../../src/server/snapshotGc.mjs");
  const { createGitRunner } = await import("../../src/server/gitExec.mjs");
  const git = createGitRunner();
  const api = sandboxApi(sb);
  const snapshotDir = join(sb.root, "xdg", "data", "opencode", "snapshot");

  const repo = (path) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "file.txt"), "original\n");
    const g = (...a) => execFileSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
    g("init", "-q");
    g("add", "-A");
    g("commit", "-qm", "init");
    return path;
  };
  // One turn that edits file.txt, so OpenCode makes the folder's undo store and can undo the edit.
  const turn = async (dir) => {
    const sid = (await api("POST", "/api/session", { location: { directory: dir }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
    await api("POST", `/api/session/${sid}/prompt`, { text: "Run exactly this shell command and nothing else: echo changed > file.txt . Then reply with the single word done" });
    await api("POST", `/api/experimental/session/${sid}/wait`);
    if (readFileSync(join(dir, "file.txt"), "utf8") !== "changed\n") throw new Error(`the turn did not edit ${dir}/file.txt`);
    return sid;
  };
  const undo = async (sid, dir) => {
    const messages = (await api("GET", `/api/session/${sid}/message`)).data;
    const user = messages.find((m) => m.type === "user");
    await api("POST", `/api/session/${sid}/revert/stage`, { messageID: user.id, files: true });
    return readFileSync(join(dir, "file.txt"), "utf8") === "original\n";
  };
  const stores = async () => {
    const out = new Map();
    for (const project of readdirSync(snapshotDir)) {
      for (const hash of readdirSync(join(snapshotDir, project))) {
        const path = join(snapshotDir, project, hash);
        out.set((await git(["config", "-f", join(path, "config"), "--get", "core.worktree"])).stdout.trim(), path);
      }
    }
    return out;
  };
  const evict = (dir) => api("DELETE", `/api/debug/location?${new URLSearchParams({ "location[directory]": dir })}`);
  const sweep = async (laterMs) => {
    const res = await sweepSnapshotStores({ snapshotDir, git, loadedDirs: listLoadedLocationDirs, activeAreas: async () => [], now: () => Date.now() + laterMs });
    return res;
  };
  const TOMORROW = 25 * 3600 * 1000;

  const base = join(sb.root, "dirs");
  const folders = {
    deleted: repo(join(base, "projects", "deleted")),
    live: repo(join(base, "projects", "live")),
    noParent: repo(join(base, "disk", "task")),
    loaded: repo(join(base, "projects", "loaded")),
    trial: repo(join(base, "manta-agent-trials-1000", "tr_1-0-abc")),
  };
  const sessions = {};
  for (const [name, dir] of Object.entries(folders)) sessions[name] = await turn(dir);
  const made = await stores();
  check("OpenCode made one undo store per folder, naming it in core.worktree", Object.values(folders).every((d) => made.has(d)), j([...made.keys()]));
  const loadedNow = await listLoadedLocationDirs();
  check("OpenCode lists the folders it has loaded", Object.values(folders).every((d) => loadedNow.includes(d)), j(loadedNow));

  for (const name of ["deleted", "noParent", "trial"]) await evict(folders[name]);
  rmSync(folders.deleted, { recursive: true, force: true });
  rmSync(dirname(folders.noParent), { recursive: true, force: true });
  rmSync(folders.loaded, { recursive: true, force: true }); // gone from disk, still loaded
  rmSync(folders.trial, { recursive: true, force: true });

  const early = await sweep(0);
  check("nothing goes before a store has been untouched for 24 h", early.removed === 0 && existsSync(made.get(folders.deleted)), early.line);

  const res = await sweep(TOMORROW);
  check("the deleted folder's store goes", !existsSync(made.get(folders.deleted)), res.line);
  check("the deleted agent-trial copy's store goes (its parent is left empty)", !existsSync(made.get(folders.trial)), res.line);
  check("the live folder's store stays", existsSync(made.get(folders.live)), res.line);
  check("a folder with a missing parent keeps its store", existsSync(made.get(folders.noParent)), res.line);
  check("a folder OpenCode has loaded keeps its store", existsSync(made.get(folders.loaded)), res.line);
  check("one journal line counts them", res.removed === 2 && res.freedBytes > 0 && j(res.kept) === j({ ...res.kept, loaded: 1, "parent-missing": 1, "folder-exists": 1 }), res.line);

  check("a live chat's own undo still works", await undo(sessions.live, folders.live));

  repo(folders.deleted);
  const again = await turn(folders.deleted);
  const renewed = await stores();
  check("a folder recreated at the same path gets a new store", renewed.has(folders.deleted), j([...renewed.keys()]));
  check("and undo works in it", await undo(again, folders.deleted));
  const after = await sweep(TOMORROW);
  check("the recreated folder's new store stays", existsSync(renewed.get(folders.deleted)), after.line);

  await evict(folders.loaded);
  await sweep(TOMORROW);
  check("once OpenCode drops the folder, its store goes", !existsSync(made.get(folders.loaded)));

  // ---- undo copies turned off, as Manta's config now does: nothing new is made, and the pass still clears what was made before
  const { mergeV2Config } = await import("../../src/server/upgradeV2Prepare.mjs");
  const off = await startSandbox({
    binary: await ensureBinary({}),
    config: { snapshots: JSON.parse(mergeV2Config("").text).snapshots, provider: { anthropic: { options: { baseURL: `${mock.url}/v1`, apiKey: "mock" } } }, permission: { shell: "allow", external_directory: "allow" } },
    env: { ANTHROPIC_API_KEY: "mock" },
  });
  try {
    const offApi = sandboxApi(off);
    const offDir = join(off.root, "xdg", "data", "opencode", "snapshot");
    const work = repo(join(off.root, "dirs", "projects", "work"));
    const sid = (await offApi("POST", "/api/session", { location: { directory: work }, model: { providerID: "anthropic", id: "claude-haiku-4-5" } })).data.id;
    await offApi("POST", `/api/session/${sid}/prompt`, { text: "Run exactly this shell command and nothing else: echo changed > file.txt . Then reply with the single word done" });
    await offApi("POST", `/api/experimental/session/${sid}/wait`);
    const found = () => (existsSync(offDir) ? readdirSync(offDir).flatMap((p) => readdirSync(join(offDir, p)).map((h) => join(offDir, p, h))) : []);
    check("undo copies off: a turn that edits a file works and makes no store", readFileSync(join(work, "file.txt"), "utf8") === "changed\n" && found().length === 0, j(found()));
    // a store left from before the upgrade, of a folder that is gone
    const old = join(offDir, "old-project", "0123456789abcdef");
    mkdirSync(old, { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", old]);
    execFileSync("git", ["config", "-f", join(old, "config"), "core.worktree", join(off.root, "dirs", "projects", "gone")]);
    const res = await sweepSnapshotStores({ snapshotDir: offDir, git, loadedDirs: async () => [], activeAreas: async () => [], now: () => Date.now() + TOMORROW });
    check("undo copies off: a store made before the upgrade still goes once its folder is gone", !existsSync(old) && res.removed === 1, res.line);
  } finally {
    await off.stop();
  }
} finally {
  await sb?.stop();
  await mock.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed || results.length === 0 ? 1 : 0);
