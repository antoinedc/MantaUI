// A server with ONE place: a failed install due for its retry while a task holds the place (review of 26 Dec, note 1).
// The real machines plugin and own-server provider over a stand-in server. Run from the repo root: ROOT=$PWD npm run test:file -- <this file>
import { execFileSync } from "node:child_process"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { test } from "node:test";
const R = process.env.ROOT;
const { createPlugin } = await import(R + "/src/coordinator/machines/plugin.mjs");
const { createOwnServerProvider } = await import(R + "/src/coordinator/machines/ownServer.mjs");
const H = 3600e3, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const place of ["taken by the launch first", "free"]) test(place, async () => {
  const d = mkdtempSync(join(tmpdir(), "one-place-")); const g = (...a) => execFileSync("git", ["-C", d, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
  g("init", "-q", "-b", "main"); writeFileSync(d + "/package-lock.json", "{}"); writeFileSync(d + "/RELEASE.json", JSON.stringify({ git_sha: "a".repeat(40) })); g("add", "-A"); g("commit", "-qm", "c");
  let time = 1e9, busy = 0, prepares = 0, installOk = false; const imgs = [], logs = [];
  const call = async ([v, n, , image]) => {
    if (v === "list") return { ok: true, images: imgs.map((i) => ({ ...i })), workspaces: [] };
    if (v === "get") return { ok: true, workspace: null };
    if (v === "prepare") { prepares++; if (busy) return { ok: false, error: "this server has no room for another workspace" }; imgs.push({ name: image, failed: !installOk, setup: "x" }); }
    return { ok: true, room: 1 - busy };
  };
  const p = createPlugin({ core: { worker() {}, linkState: () => "online" }, store: { getRun: () => null, getResult: () => null, liveRuns: () => [] }, gateway: {}, now: () => time, log: (l, m) => logs.push(m),
    provider: createOwnServerProvider({ call, box: "b" }), config: { machines: { url: "https://x", box: "b", releaseRoot: d, stateFile: join(d, "s.json"), settings: { projects: { p: { setup: "npm ci" } }, maxMachines: Infinity, dailyUsd: Infinity } } } });
  const prep = async () => { const r = p.prepare("p", { repoDir: d }); await sleep(700); return r; };
  await prep(); installOk = true; time += 6 * H; busy = place === "free" ? 0 : 1;
  await prep(); const blocked = p.account.blocked(); busy = 0;
  time += 5 * H; await prep(); const after5h = prepares; const failed5h = (await call(["list"])).images.at(-1).failed;
  console.log(JSON.stringify({ place, blockedRightAfter: blocked, tries: after5h, stillWithoutPackages5hLater: failed5h, logs: logs.filter((x) => /takes no task|not tried/.test(x)) }));
  p.stop();
});
