// windowsStore.e2e.mjs — the trial record beside a REAL tmux, on a private socket and a private state folder. Not part of
// `npm test`; run it on a throwaway machine:
//
//   node --import ./scripts/testSandbox.mjs src/server/windowsStore.e2e.mjs
//
// Opens 60 windows in 6 workspaces, ten at a time, then renames, marks, re-bases, deletes a folder, uses a symlinked one,
// closes and restarts the store. No failing difference is expected. Prints the time of one comparison.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "windows-e2e-")));
// never the live tmux: a private socket folder, and no $TMUX (it would win over TMUX_TMPDIR)
delete process.env.TMUX;
process.env.TMUX_TMPDIR = root;
process.env.MANTA_STATE_HOME = join(root, "state");

const tmux = await import("./tmux.mjs");
const { createWindowsStore, isFailingDiff } = await import("./windowsStore.mjs");
const { statePath } = await import("../shared/paths.mjs");

const lines = [];
const times = [];
let store;
function start() {
  store = createWindowsStore({ log: (line) => { lines.push(line); console.log(line); } });
  tmux.setWindowsShadow({
    ...store,
    listed: (...args) => {
      const from = performance.now();
      store.listed(...args);
      times.push(performance.now() - from);
    },
  });
}
const list = () => { tmux._resetProjectListCache(); return tmux.listProjects(null); };
// tmux needs a moment before a new pane reports the holder command and its folder
const settle = () => new Promise((r) => setTimeout(r, 300));
let seen = 0;
async function quiet(step) {
  await settle();
  await list();
  // also what the listings taken during the step's own changes logged
  const diffs = lines.slice(seen).filter((l) => l.includes(" diff "));
  seen = lines.length;
  console.log(`-- ${step}: ${diffs.length} difference line(s)`);
}

const folder = (name) => { const dir = join(root, name); mkdirSync(dir, { recursive: true }); return dir; };
let made = 0;
const oc = { createSession: async () => ({ id: `ses_e2e${++made}` }) };

try {
  start();
  await list(); // no tmux server yet: not compared
  mkdirSync(join(root, "real-start"));
  symlinkSync(join(root, "real-start"), join(root, "linked-start"));
  const spaces = ["w1", "w2", "w3", "w4", "w5", "w6"];
  await tmux.newSession({ name: "w1", cwd: folder("f1"), windowName: "first", chatMode: true, oc });
  await list(); // the import
  await tmux.newSession({ name: "w2", cwd: join(root, "linked-start"), windowName: "first", chatMode: true, oc });
  for (const name of spaces.slice(2)) await tmux.newSession({ name, cwd: folder(`f-${name}`), windowName: "first", chatMode: true, oc });
  await quiet("six workspaces");

  const wanted = spaces.flatMap((name) => Array.from({ length: 9 }, (_, i) => ({ name, i })));
  for (let at = 0; at < wanted.length; at += 10) {
    await Promise.all(wanted.slice(at, at + 10).map(({ name, i }) =>
      // every ninth is a shell, as a forked chat is
      tmux.newWindow({ sessionName: name, windowName: `n${i}`, cwd: folder(`f-${name}-${i}`), chatMode: i !== 8, oc })));
    await quiet(`ten opened (${at / 10 + 1})`);
  }
  assert.equal((await list()).reduce((n, p) => n + p.windows.length, 0), 60);
  times.length = 0;
  for (let i = 0; i < 200; i++) await list();
  const sorted = [...times].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  console.log(`comparison with 60 windows: p50=${p50.toFixed(3)} ms p95=${p95.toFixed(3)} ms (n=${sorted.length})`);

  const index = async (name, n) => (await list()).find((p) => p.tmuxSession === name).windows[n].index;
  await tmux.renameWindow({ sessionName: "w1", windowIndex: await index("w1", 1), newName: "renamed" });
  await tmux.renameSession({ oldName: "w6", newName: "w6b" });
  await quiet("renames");
  const signs = ["a ## b", "a#{x}b", "#H"];
  for (const name of signs) await tmux.newWindow({ sessionName: "w4", windowName: name, cwd: folder("with ## and #{x}"), chatMode: true, oc });
  await tmux.renameWindow({ sessionName: "w4", windowIndex: await index("w4", 1), newName: "b#{x} ## #H" });
  await quiet("names and a folder with #");
  const named = (await list()).find((p) => p.tmuxSession === "w4").windows.map((w) => w.name);
  for (const name of [...signs, "b#{x} ## #H"]) assert.ok(named.includes(name), `kept as written: ${name}`);
  const marked = await index("w2", 2);
  await tmux.restampSessionId("w2", marked, "ses_e2ecleared");
  await tmux.stampOwner("w2", marked, "view");
  await tmux.stampViewArmed("w2", marked);
  await tmux.stampWorktreePath("w2", marked, folder("tree"));
  await tmux.setWindowOption("w2", marked, "@manta-forge-issue", "o/r#1");
  await quiet("marks");
  await tmux.rebaseHolder("w2", marked, folder("parent"));
  await quiet("re-base");
  await tmux.stampWorktreePath("w2", marked, "");
  const forked = await tmux.newWindowGetIndex("w3", "fork", folder("fork"));
  await tmux.restampSessionId("w3", forked, "ses_e2efork");
  await tmux.createStampedChatWindow({ sessionName: "w3", tempName: "handoff-e2e", cwd: folder("handoff"), sessionId: "ses_e2ehandoff" });
  await tmux.selectWindow({ sessionName: "w3", windowIndex: await index("w3", 0) });
  await quiet("fork, stamped window, select");
  rmSync(join(root, "f-w4-3"), { recursive: true });
  await quiet("a folder deleted");
  symlinkSync(folder("real"), join(root, "linked"));
  await tmux.newWindow({ sessionName: "w4", windowName: "linked", cwd: join(root, "linked"), chatMode: true, oc });
  await quiet("a symlinked folder");
  await tmux.restoreChatWindow({ sessionName: "w4", windowIndex: 30, windowName: "restored", cwd: folder("restore"), opencodeSessionId: "ses_e2erestored" });
  await tmux.restoreChatWindow({ createSession: true, sessionName: "w7", windowIndex: 5, windowName: "restored", cwd: folder("restore7"), opencodeSessionId: "ses_e2erestored7", mantaOwned: true });
  await quiet("restores");
  await tmux.killWindow({ sessionName: "w5", windowIndex: await index("w5", 3) });
  await tmux.killWindow({ sessionName: "w5", windowIndex: await index("w5", 0) });
  await tmux.killWindow({ sessionName: "w7", windowIndex: 5 });
  await tmux.killSession("w6b");
  await quiet("closes");

  await store.flush();
  start(); // the store restarts on its file
  await quiet("store restarted");
  assert.ok(lines.at(-1).endsWith("diffs=0"), lines.at(-1));
  await store.flush();
  rmSync(statePath("windows.json"));
  start(); // and imports afresh from tmux
  await list();
  await quiet("imported afresh");
  store.sum();

  const failing = lines.filter((l) => {
    const m = l.match(/diff origin=(\S+) op=\S+ kind=(\S+) chat=(\d)/);
    return m && isFailingDiff(m[1], m[2], m[3] === "1");
  });
  assert.deepEqual(failing, [], "failing differences");
  assert.ok(!lines.some((l) => l.includes("off reason=error") || l.includes("save-failed")));
  assert.ok(p95 <= 0.5, `p95 ${p95} ms`);
  console.log("e2e: PASS");
} finally {
  tmux.setWindowsShadow(null);
  await store?.flush();
  try {
    execFileSync("tmux", ["kill-server"], { env: process.env, stdio: "ignore" });
  } catch {
    // no server left to kill
  }
  rmSync(root, { recursive: true, force: true });
}
