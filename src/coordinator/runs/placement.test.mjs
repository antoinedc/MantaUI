import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { boxOnlyPath, placeOnServer, placeRun } from "./placement.mjs";
import { createWorkerSettings } from "./settings.mjs";

const settings = { enabled: true, projects: { app: { setup: "npm ci" } }, agents: ["dev"], maxMachines: 3, dailyUsd: 30 };
const job = { agent: "agent-dev", isolation: "worktree", launch: { model: { providerID: "anthropic", modelID: "claude-sonnet" } } };
const facts = { settings, projectId: "app", snapshotReady: true, machines: 2, spentUsd: 29, baseExists: true, boxOnly: null };

const rows = [
  ["all conditions hold", {}, {}, "machine"],
  ["every project and agent", { agent: "agent-qa" }, { projectId: "other", settings: { ...settings, projects: "all", agents: "all" } }, "machine"],
  ["every project, project unknown", {}, { projectId: null, settings: { ...settings, projects: "all" } }, "box"],
  ["every agent, not an agent's task", { agent: "build" }, { settings: { ...settings, agents: "all" } }, "box"],
  ["the account takes no task now", {}, { blocked: "full" }, "box"],
  ["no settings", {}, { settings: null }, "box"],
  ["turned off", {}, { settings: { ...settings, enabled: false } }, "box"],
  ["project not listed", {}, { projectId: "other" }, "box"],
  ["project unknown", {}, { projectId: null }, "box"],
  ["an object's own member is not a project", {}, { projectId: "constructor" }, "box"],
  ["agent not listed", { agent: "agent-qa" }, {}, "box"],
  ["not an agent's task", { agent: "build" }, {}, "box"],
  ["works in the chat's folder", { isolation: "none" }, {}, "box"],
  ["no worktree asked for", { isolation: undefined }, {}, "box"],
  ["not a Claude model", { launch: { model: { providerID: "openai", modelID: "gpt" } } }, {}, "box"],
  ["no model named", { launch: { model: null } }, {}, "box"],
  ["a routine", { routine: { routineId: "r" } }, {}, "box"],
  ["a tracker handler", { tracker: { itemId: "i" } }, {}, "machine"],
  ["the Architect", { architect: { rootJobId: "a" } }, {}, "box"],
  ["a round of a task that ran on the box", { continues: "old" }, {}, "box"],
  ["a round of a task that ran on a machine", { continues: "old", place: { on: "machine" } }, {}, "machine"],
  ["no snapshot ready", {}, { snapshotReady: false }, "box"],
  ["at the machine limit", {}, { machines: 3 }, "box"],
  ["machine count unknown", {}, { machines: undefined }, "box"],
  ["no machine limit set", {}, { settings: { ...settings, maxMachines: undefined } }, "box"],
  ["at the daily limit", {}, { spentUsd: 30 }, "box"],
  ["spend unknown", {}, { spentUsd: undefined }, "box"],
  ["the base commit is not here", {}, { baseExists: false }, "box"],
  ["the brief names a box-only file", {}, { boxOnly: "/home/me/.keys/token" }, "box"],
  ["the brief was not looked at", {}, { boxOnly: undefined }, "box"],
];

test("placeRun: a machine only when every condition holds", () => {
  for (const [name, jobOver, factsOver, on] of rows) {
    const out = placeRun({ ...job, ...jobOver }, { ...facts, ...factsOver });
    assert.equal(out.on, on, name);
    assert.ok(out.why, `${name}: says why`);
  }
});

test("the settings file: missing, unreadable or off means off; read again when it changes; never written", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-workers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "workers.json");
  const warned = [];
  const read = createWorkerSettings({ file, log: (m) => warned.push(m) });

  assert.equal(read(), null);
  assert.equal(existsSync(file), false);
  assert.deepEqual(warned, []);

  const write = (text, second) => {
    writeFileSync(file, text);
    utimesSync(file, second, second);
  };
  write(JSON.stringify(settings), 1000);
  assert.deepEqual(read(), settings);
  write("{ not json", 2000);
  assert.equal(read(), null);
  assert.equal(read(), null);
  assert.equal(warned.length, 1, "said once per version of the file");
  write(JSON.stringify({ ...settings, enabled: false, stopRunning: true }), 3000);
  assert.deepEqual(read(), { ...settings, enabled: false, stopRunning: true }, "off, and what it says about running tasks is kept");
  write("null", 4000);
  assert.equal(read(), null);
  rmSync(file);
  assert.equal(read(), null);
});

test("placeRun: a box-only brief is said without the path, before the snapshot is looked at", () => {
  const out = placeRun(job, { ...facts, boxOnly: "/home/me/.keys/prod-token", snapshotReady: false });
  assert.deepEqual(out, { on: "box", why: "the brief names a file that is only on the box" });
});

/** The box as a lookup: path → where it really is, null when there is nothing. `link` leads into the project. */
const HOME = "/home/me";
const disk = new Map(
  [
    "/", "/home", HOME, "/tmp", "/tmp/notes.txt", "/srv/app", "/srv/app/src/x.js", "/srv/other", "/srv/app-old",
    `${HOME}/.secrets`, `${HOME}/.secrets/token`, `${HOME}/.local/bin/tool`, `${HOME}/.agents/skills/x/SKILL.md`,
    `${HOME}/.manta/agents/dev/agent.md`, `${HOME}/.config/opencode/AGENTS.md`, "/etc/hosts", "/usr/bin/env",
    "/var/log/syslog", "/lib64/ld.so", "/dev/null", "/opt/node/bin/node",
  ].map((p) => [p, p]),
);
disk.set(`${HOME}/app`, "/srv/app");
disk.set(`${HOME}/app/src/x.js`, "/srv/app/src/x.js");
disk.set("/srv/app/outside", `${HOME}/.secrets/token`);
const find = (text, project = "/srv/app") => boxOnlyPath(text, { home: HOME, project, realpath: (p) => disk.get(p) ?? null });

test("boxOnlyPath: what exists only on the box", () => {
  for (const [text, path] of [
    ["use the key in ~/.secrets/token please", `${HOME}/.secrets/token`],
    ["$(cat $HOME/.secrets/token)", `${HOME}/.secrets/token`],
    ["read `/tmp/notes.txt`.", "/tmp/notes.txt"],
    ["see (/srv/other), then go", "/srv/other"],
    ["**/srv/other/**", "/srv/other"],
    ["the folder /srv/other/ has it", "/srv/other"],
    ["KEY=/home/me/.secrets/token:3", `${HOME}/.secrets/token`],
    ["a sibling with the same prefix: /srv/app-old", "/srv/app-old"],
    ["\"/home/me/.secrets/token\"?", `${HOME}/.secrets/token`],
    ["a link in the project that leads out: /srv/app/outside", "/srv/app/outside"],
    ["first /srv/app/src/x.js then /srv/other and /tmp/notes.txt", "/srv/other"],
  ]) assert.equal(find(text), path, text);
});

test("boxOnlyPath: what a machine has too, or what is no path of this box", () => {
  for (const text of [
    "fix the parser",
    "edit /srv/app/src/x.js and /srv/app.",
    "edit /home/me/app/src/x.js",
    "run ~/.local/bin/tool",
    "read ~/.agents/skills/x/SKILL.md and $HOME/.manta/agents/dev/agent.md and ~/.config/opencode/AGENTS.md",
    "there is no /home/me/.secrets/missing here",
    "see https://example.com/srv/other and file:///srv/other",
    "open https://example.com/view?file=/srv/other",
    "relative: srv/other, ./tmp/notes.txt, src/**/tmp/notes.txt",
    "/etc/hosts /usr/bin/env /var/log/syslog /lib64/ld.so /dev/null /opt/node/bin/node",
    "your home is ~/ or /home/me, scratch goes in /tmp",
    "red / green, and // a comment",
  ]) assert.equal(find(text), null, text);
  // the project reached through a link, named by its real path
  assert.equal(find("edit /srv/app/src/x.js", `${HOME}/app`), null);
  assert.equal(find(undefined), null);
});

test("boxOnlyPath with the real disk: an unreadable place counts, a missing one doesn't", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-box-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  mkdirSync(join(dir, "project"), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(dir, "secret"), "x");
  symlinkSync(join(dir, "project"), join(dir, "linked"));
  const look = (text) => boxOnlyPath(text, { home, project: join(dir, "project") });
  assert.equal(look(`cat ${dir}/secret`), `${dir}/secret`);
  assert.equal(look(`cat ${dir}/nothing and ${dir}/secret/under-a-file`), null);
  assert.equal(look(`cd ${dir}/linked`), null);
});

test("a server of the user's own: what the task is first, then whether the server can take it", () => {
  const job = { isolation: "worktree", launch: { model: { providerID: "anthropic" } }, agent: "agent-anything" };
  const facts = { reachable: true, snapshotReady: true, room: 1, baseExists: true, boxOnly: null };
  assert.equal(placeOnServer(job, facts).on, "machine");
  for (const [change, why] of [[{ reachable: false }, /reached/], [{ walls: false }, /safety check failed/], [{ snapshotReady: false }, /prepared/], [{ room: 0 }, /full/], [{ baseExists: false }, /base commit/], [{ boxOnly: "/x" }, /only on the box/]]) {
    const placed = placeOnServer(job, { ...facts, ...change });
    assert.equal(placed.on, "box");
    assert.match(placed.why, why);
  }
  assert.match(placeOnServer({ ...job, routine: true }, facts).why, /routine/);
});
