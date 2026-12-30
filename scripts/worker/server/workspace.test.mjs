// The verbs against a stand-in for the system's programs (useradd, systemctl, …): what is checked, written and ordered. The walls
// and the real programs are vm.e2e.mjs's, on a throwaway machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { capacity, createWorkspaces, fileLock, parseArgs, parseEnrol } from "./workspace.mjs";

function world(t, { memoryGB = 8 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "manta-ws-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = Object.fromEntries(["state", "releases", "units", "run", "runtime"].map((n) => [n, join(root, n)]));
  for (const d of [join(paths.state, "workspaces"), join(paths.state, "homes"), join(paths.state, "images/proj/project"), join(paths.releases, "r1"), paths.units]) mkdirSync(d, { recursive: true });
  symlinkSync(join(paths.releases, "r1"), join(paths.releases, "current"));
  writeFileSync(join(paths.state, "config.json"), '{"proxyPort":8790}');
  writeFileSync(join(paths.units, "mantaworkspaces.slice"), "[Slice]\n"); // as install.mjs leaves it
  paths.rootHome = join(root, "root-home");
  mkdirSync(paths.rootHome);
  // as `probe` leaves it
  mkdirSync(paths.run);
  writeFileSync(join(paths.run, "walls-ok"), "ok");
  writeFileSync(join(root, "resolv.conf"), "nameserver 127.0.0.53\nnameserver 192.0.2.53\n");
  const cgroup = join(root, "cgroup");
  const w = { paths, users: new Set(), calls: [], inputs: [], clock: 1_000_000, cutAt: null, downloads: [], available: 4e9, memoryMax: "infinity" };
  /** The tasks' group as the kernel shows it: all it is charged with, and the parts of that in memory.stat. */
  w.tasksUse = (current, stat = {}) => {
    mkdirSync(cgroup, { recursive: true });
    writeFileSync(join(cgroup, "memory.current"), `${current}\n`);
    writeFileSync(join(cgroup, "memory.stat"), Object.entries({ anon: 0, file: 0, shmem: 0, inactive_file: 0, active_file: 0, slab_reclaimable: 0, ...stat }).map(([k, v]) => `${k} ${v}\n`).join(""));
  };
  async function run(command, args, { input } = {}) {
    w.calls.push([command, ...args].join(" "));
    w.onCommand?.(w.calls.at(-1));
    if (w.failOnce === w.calls.at(-1)) {
      w.failOnce = null;
      throw new Error("address already in use");
    }
    if (input !== undefined) w.inputs.push(input);
    if (w.cutAt === command || w.cutAt === `${command} ${args[0]}` || w.cutAt === w.calls.at(-1)) throw new Error(`cut at ${command}`);
    if (command === "getent") return { status: w.users.has(args[1]) ? 0 : 2 };
    if (command === "useradd") {
      assert.ok(!w.users.has(args.at(-1)), "useradd of a user that exists");
      w.users.add(args.at(-1));
    }
    if (command === "userdel") w.users.delete(args[0]);
    if (command === "cp" && w.stall && args[3].includes("/homes/a.new")) await w.stall;
    if (command === "cp") cpSync(args[2], args[3], { recursive: true });
    if (command === "pgrep") return { status: 1 };
    if (command === "du") return { status: 0, stdout: `${w.imageBytes ?? 1000}\t${args[1]}\n` };
    if (command === "systemctl" && args[1] === "--property=MemoryMax") return { status: 0, stdout: `${w.memoryMax}\n` };
    if (command === "systemctl" && args[0] === "set-property") w.memoryMax = args.at(-1).replace("MemoryMax=", "");
    if (command === "systemctl" && args[0] === "show") return { status: 0, stdout: `${w.status}\n` };
    return { status: 0 };
  }
  const ws = createWorkspaces({
    paths,
    run,
    now: () => w.clock,
    memory: () => ({ total: memoryGB * 1e9, available: w.available }),
    cgroup,
    freeDisk: () => w.free ?? 50e9,
    resolveHost: async () => (w.boxAddresses ?? ["203.0.113.7"]).map((address) => ({ address })),
    resolvConf: join(root, "resolv.conf"),
    download: async (name, file, sha256) => {
      w.downloads.push([name, sha256]);
      writeFileSync(file, "bundle");
    },
  });
  w.call = (words, stdin) => ws.call(words.split(" "), async () => stdin);
  w.make = (name = "a") => w.call(`make ${name} --image proj --limit-ms 60000 --keep-ms 5000`);
  w.dropIn = (name) => readFileSync(join(paths.units, `manta-ws@${name}.service.d/workspace.conf`), "utf8");
  return w;
}

const ENROL = JSON.stringify({ url: "https://box.example", code: "MARKER-CODE", kind: "byo" });

test("only the exact shape of each verb is accepted", () => {
  for (const bad of ["", "bash", "constructor", "make", "make A --image p --limit-ms 1 --keep-ms 1", "make ../a --image p --limit-ms 1 --keep-ms 1", "make a --image ../x --limit-ms 1 --keep-ms 1", "make a --image p --limit-ms 1", "rest a --for-ms -1", "rest a --for-ms 1e3", "rest a;id --for-ms 1", "remove -a", "list extra", "get a b", "login a token-as-argument"]) {
    assert.throws(() => parseArgs(bad.split(" ").filter(Boolean)), bad);
  }
  assert.deepEqual(parseArgs("make a-1 --image p --limit-ms 5 --keep-ms 99999999999".split(" ")), { verb: "make", name: "a-1", image: "p", limitMs: 5, keepMs: 99999999999 });
  for (const bad of ["MARKER-nonsense", '{"url":"file:///x","code":"MARKER","kind":"byo"}', '{"url":"https://b","code":"MAR KER","kind":"byo"}', '{"url":"https://b","code":"MARKER","kind":"freestyle-task"}']) {
    assert.throws(() => parseEnrol(bad), (e) => !e.message.includes("MARKER"));
  }
});

test("the entry refuses before it touches anything", () => {
  const entry = fileURLToPath(new URL("./manta-workspace", import.meta.url));
  for (const args of [["ssh", "list"], ["rm", "-rf", "/"], [], ["make", "../x"]]) {
    const r = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(JSON.parse(r.stdout).ok, false);
    // there is one way in: the verbs themselves
    if (args[0] === "ssh") assert.match(JSON.parse(r.stdout).error, /^unknown verb/);
  }
});

test("how many at once: (memory − 1 GB) ÷ 3 GB, from 1 to 10", () => {
  // servers of 2.5 GB, 3.8 GiB, 7.6 GiB, 15.6 GiB and 31 GiB
  assert.deepEqual([2.5e9, 3.8 * 2 ** 30, 7.6 * 2 ** 30, 15.6 * 2 ** 30, 31 * 2 ** 30].map(capacity), [1, 1, 2, 5, 10]);
});

const setLimits = (w) => w.calls.filter((c) => c.startsWith("systemctl set-property"));

// 4 GB available with idle tasks, less the 1 GB reserve
test("readings set the tasks' memory limit: what is free or theirs, less 1 GB, and never under 0.5 GB", async (t) => {
  const limitWith = async (available, taken) => {
    const w = world(t);
    w.available = available;
    if (taken) w.tasksUse(taken, { anon: taken });
    await w.call("readings");
    return Number(w.memoryMax);
  };
  assert.equal(await limitWith(3e9, 0), 2e9, "idle");
  assert.equal(await limitWith(1e9, 2e9), 2e9, "a task holding 2 GB leaves the limit as idle");
  assert.equal(await limitWith(3.5e9, 0), 2.5e9);
  assert.equal(await limitWith(1.5e9, 0), 0.5e9, "the user's programs holding 2 GB more lower it by 2 GB");
  assert.equal(await limitWith(0.2e9, 0), 0.5e9, "the floor");
});

test("the tasks' file cache is not what they hold, shared memory is", async (t) => {
  const w = world(t);
  w.available = 2e9;
  // 3 GB charged: 1 GB of their own, 0.4 GB shared (in `file`, can't be dropped), 1.6 GB that can
  w.tasksUse(3e9, { anon: 1e9, file: 1.7e9, shmem: 0.4e9, inactive_file: 0.8e9, active_file: 0.5e9, slab_reclaimable: 0.3e9 });
  await w.call("readings");
  assert.equal(w.memoryMax, String(2e9 + 1.4e9 - 1e9));
});

test("the limit is set for this boot, once, and again only when it moves by more than 256 MB", async (t) => {
  const w = world(t);
  await w.call("readings"); // no group yet: set all the same
  assert.deepEqual(setLimits(w), ["systemctl set-property --runtime mantaworkspaces.slice MemoryMax=3000000000"]);
  w.available = 4.25e9;
  await w.call("readings");
  w.available = 3.75e9;
  await w.call("readings");
  assert.equal(setLimits(w).length, 1);
  w.available = 3.7e9;
  await w.call("readings");
  assert.equal(w.memoryMax, "2700000000");
  assert.equal(setLimits(w).length, 2);
});

test("a limit that can't be set fails the reading", async (t) => {
  const w = world(t);
  w.cutAt = "systemctl set-property";
  await assert.rejects(w.call("readings"), /cut at/);
});

test("make, login, start, rest, wake, remove; each again", async (t) => {
  const w = world(t);
  assert.equal((await w.make()).state, "made");
  const creds = JSON.parse(w.inputs.find((i) => i.includes("claudeAiOauth")));
  assert.match(creds.claudeAiOauth.accessToken, /^manta-placeholder-[0-9a-f]{64}$/);
  const users = () => w.calls.filter((c) => c.startsWith("useradd")).length;
  assert.equal((await w.make()).state, "made");
  assert.equal(users(), 1);

  await w.call("login a", "MARKER-TOKEN\n");
  assert.deepEqual(JSON.parse(readFileSync(join(w.paths.run, "a.json"), "utf8")), { placeholder: creds.claudeAiOauth.accessToken, token: "MARKER-TOKEN" });

  assert.equal((await w.call("start a", ENROL)).state, "running");
  assert.match(w.dropIn("a"), /IPAddressAllow=203\.0\.113\.7 127\.0\.0\.53 192\.0\.2\.53\n/);
  assert.match(w.dropIn("a"), /MANTA_CLAUDE_LOGIN_PROXY=http:\/\/127\.0\.0\.1:8790/);
  assert.ok(w.calls.some((c) => c.startsWith("runuser -u mw-a ")), "the enrol file is written as the workspace's user");
  assert.equal((await w.call("start a", ENROL)).state, "running");

  assert.equal((await w.call("rest a --for-ms 9000")).login, false);
  assert.equal((await w.call("rest a --for-ms 9000")).state, "resting");
  await assert.rejects(w.call("start a", ENROL), /wake it/);
  assert.equal((await w.call("wake a --limit-ms 60000 --keep-ms 5000")).state, "running");

  await w.call("remove a");
  await w.call("remove a");
  assert.equal(w.users.size, 0);
  assert.deepEqual(readdirSync(join(w.paths.state, "homes")), []);
  assert.equal((await w.call("get a")).workspace, null);

  // no secret in any argument of any program, nor in a record or a unit
  assert.doesNotMatch(w.calls.join("\n"), /MARKER/);
});

test("a workspace that expires, rests or is removed keeps no secret file; a restart of one that goes on keeps them", async (t) => {
  const w = world(t);
  const folder = join(w.paths.runtime, "manta-secrets-manta-ws@a");
  const task = join(folder, "sessions/ses_1/.project");
  const bring = () => {
    mkdirSync(task, { recursive: true });
    writeFileSync(join(folder, "EVERY"), "made-up-shared");
    writeFileSync(join(task, "TOKEN"), "made-up-project");
  };
  const files = () => readdirSync(folder, { recursive: true }).sort();
  const running = async () => {
    await w.make();
    await w.call("login a", "MARKER-TOKEN\n");
    await w.call("start a", ENROL);
    bring();
  };

  await running();
  // the box asks again, and the server has restarted: the same task goes on
  await w.call("start a", ENROL);
  await w.call("login a", "MARKER-TOKEN\n");
  assert.deepEqual(await w.call("expire"), { expired: [] });
  assert.deepEqual(files(), ["EVERY", "sessions", "sessions/ses_1", "sessions/ses_1/.project", "sessions/ses_1/.project/TOKEN"]);

  await w.call("rest a --for-ms 9000");
  assert.deepEqual(files(), []);

  await w.call("wake a --limit-ms 60000 --keep-ms 5000");
  bring();
  w.clock += 60_001; // its limit, mid-round, with no box to say anything
  await w.call("expire");
  assert.equal((await w.call("get a")).workspace.state, "resting");
  assert.deepEqual(files(), []);

  await w.call("wake a --limit-ms 60000 --keep-ms 5000");
  bring();
  await w.call("remove a");
  assert.deepEqual(files(), []);
});

test("two workspaces get their own port and placeholder; a full server takes no more", async (t) => {
  const w = world(t, { memoryGB: 7.6 });
  await w.make("a");
  await w.make("b");
  assert.match(w.dropIn("a"), /LOOPBACK_PORT=8800\n/);
  assert.match(w.dropIn("b"), /LOOPBACK_PORT=8801\n/);
  assert.equal(new Set(w.inputs.filter((i) => i.includes("claudeAiOauth"))).size, 2);
  assert.deepEqual(await w.call("room"), { room: 0, max: 2, noDiskFor: [] });
  await assert.rejects(w.make("c"), /no room/);
  await w.call("rest a --for-ms 9000");
  assert.equal((await w.call("room")).room, 1);
});

for (const at of ["useradd", "cp", "chown", "runuser", "systemctl"]) {
  test(`make cut at ${at}: made again it is whole, or removed it leaves nothing`, async (t) => {
    const w = world(t);
    w.cutAt = at;
    await assert.rejects(w.make(), /cut at/);
    w.cutAt = null;
    assert.equal((await w.make()).state, "made");
    assert.ok(existsSync(join(w.paths.state, "homes/a/project")));
    w.cutAt = at === "useradd" || at === "cp" || at === "chown" ? "systemctl" : at;
    await assert.rejects(w.make("b"));
    w.cutAt = null;
    await w.call("remove b");
    assert.deepEqual([...w.users], ["mw-a"]);
  });
}

test("systemd holds each workspace's port before anything runs in it; a port taken meanwhile is replaced", async (t) => {
  const w = world(t);
  const socketFile = () => readFileSync(join(w.paths.units, "manta-ws@a.socket.d/port.conf"), "utf8");
  await w.make();
  assert.match(socketFile(), /ListenStream=127\.0\.0\.1:8800\n/);
  assert.match(w.dropIn("a"), /Requires=manta-ws@a\.socket\n/);
  assert.ok(w.calls.includes("systemctl start manta-ws@a.socket"), "held from make on");
  await w.call("start a", ENROL);
  w.calls.length = 0;
  await w.call("rest a --for-ms 9000");
  const at = (c) => w.calls.indexOf(c);
  assert.ok(at("systemctl disable --quiet --now manta-ws@a.socket") >= 0);
  assert.ok(at("systemctl disable --quiet --now manta-ws@a.socket") < at("systemctl stop manta-ws@a.service"), "or a connection would start it again");
  w.failOnce = "systemctl start manta-ws@a.socket";
  await w.call("wake a --limit-ms 60000 --keep-ms 5000").catch((e) => assert.fail(e.message));
  assert.doesNotMatch(socketFile(), /:8800\n/);
  assert.equal(/:(\d+)\n/.exec(socketFile())[1], /LOOPBACK_PORT=(\d+)\n/.exec(w.dropIn("a"))[1]);
  await w.call("remove a");
  assert.ok(!existsSync(join(w.paths.units, "manta-ws@a.socket.d")));
});

test("a long copy holds up only its own workspace: another is made, and readings are answered", { timeout: 20000 }, async (t) => {
  const w = world(t);
  let release;
  w.stall = new Promise((r) => (release = r));
  const slow = w.make("a");
  while (!w.calls.some((c) => c.startsWith("cp "))) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await w.make("b")).state, "made");
  const readings = await w.call("readings");
  assert.deepEqual([readings.running, readings.max, readings.memoryTotal, readings.memoryAvailable, readings.diskFree], [2, 2, 8e9, 4e9, 50e9]);
  assert.ok(readings.cores >= 1 && readings.load >= 0);
  // the same workspace again waits for the first, so nothing of it is made twice
  let again = null;
  const second = w.make("a").then((r) => (again = r));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(again, null);
  release();
  await Promise.all([slow, second]);
  assert.equal(again.state, "made");
  assert.equal(w.calls.filter((c) => c.startsWith("useradd")).length, 2);
});

test("two made at once never take the same port or the last place", async (t) => {
  const w = world(t, { memoryGB: 7.6 });
  const made = await Promise.allSettled(["a", "b", "c"].map((n) => w.make(n)));
  assert.equal(made.filter((r) => r.status === "fulfilled").length, 2);
  const ports = made.flatMap((r) => (r.status === "fulfilled" ? [/PORT=(\d+)/.exec(w.dropIn(r.value.name))[1]] : []));
  assert.equal(new Set(ports).size, 2);
});

test("until the probe proves the walls, nothing is made or started; the probe leaves nothing", async (t) => {
  const w = world(t);
  rmSync(join(w.paths.run, "walls-ok"));
  await assert.rejects(w.make(), /not proven/);
  assert.equal((await w.call("readings")).walls, false);
  w.failOnce = "systemctl start manta-ws@probe_.service";
  w.status = "10";
  await assert.rejects(w.call("probe"), /metadata address can be reached/);
  await assert.rejects(w.make(), /not proven/);
  const left = () => [w.users.size, readdirSync(w.paths.rootHome), readdirSync(w.paths.run), existsSync(join(w.paths.units, "manta-ws@probe_.service.d")), readdirSync(join(w.paths.state, "homes"))];
  assert.deepEqual(left(), [0, [], [], false, []]);
  assert.deepEqual(await w.call("probe"), { walls: true });
  assert.deepEqual(left(), [0, [], ["walls-ok"], false, []]);
  assert.equal((await w.make()).state, "made");
});

const probeService = async (w) => {
  w.failOnce = "systemctl start manta-ws@probe_.service";
  w.status = "1";
  let dropIn;
  w.onCommand = (line) => line === "systemctl start manta-ws@probe_.service" && (dropIn = w.dropIn("probe_"));
  await w.call("probe").catch(() => {});
  return dropIn;
};

test("the walls are checked with the name-server exceptions a task gets", async (t) => {
  const w = world(t);
  assert.match(await probeService(w), /^IPAddressAllow=127\.0\.0\.53 192\.0\.2\.53$/m);
});

test("a name server at the cloud's metadata address: joining is refused, and neither start nor prepare opens it", async (t) => {
  const w = world(t);
  writeFileSync(join(w.paths.run, "..", "resolv.conf"), "nameserver 169.254.169.254\nnameserver 192.0.2.53\n");
  await w.make("a");
  await w.call("start a", ENROL);
  assert.match(w.dropIn("a"), /IPAddressAllow=203\.0\.113\.7 192\.0\.2\.53\n/);
  let prepared;
  w.onCommand = (line) => line === "systemctl start manta-ws@b.service" && (prepared = w.dropIn("b"));
  await w.call("prepare b --image other", JSON.stringify({ ref: "refs/heads/main", branch: "main", sha256: "a".repeat(64), download: "x".repeat(43), install: "" }));
  assert.match(prepared, /IPAddressAllow=192\.0\.2\.53\n/);
  await assert.rejects(w.call("probe"), /the walls don't work on this server: the cloud's metadata address can be reached/);
  assert.equal(existsSync(join(w.paths.run, "walls-ok")), false);
});

test("a box name that resolves to the metadata address is refused at start and wake, and never opened", async (t) => {
  for (const address of ["169.254.169.254", "::ffff:169.254.169.254"]) {
    const w = world(t);
    await w.make("a");
    w.boxAddresses = ["203.0.113.7", address];
    await assert.rejects(w.call("start a", ENROL), /can't be used safely/);
    w.boxAddresses = undefined;
    await w.call("start a", ENROL);
    await w.call("rest a --for-ms 9000");
    w.boxAddresses = [address];
    await assert.rejects(w.call("wake a --limit-ms 60000 --keep-ms 5000"), /can't be used safely/);
    assert.doesNotMatch(w.dropIn("a"), /169\.254|a9fe/);
    assert.ok(!w.calls.slice(w.calls.findLastIndex((c) => c.startsWith("systemctl stop manta-ws@a"))).includes("systemctl start manta-ws@a.service"));
  }
});

test("loopback and private name servers and box addresses are opened as before", async (t) => {
  const w = world(t);
  w.boxAddresses = ["192.168.1.10"];
  writeFileSync(join(w.paths.run, "..", "resolv.conf"), "nameserver 127.0.0.53\nnameserver 10.0.0.2\n");
  await w.make("a");
  await w.call("start a", ENROL);
  assert.match(w.dropIn("a"), /IPAddressAllow=192\.168\.1\.10 127\.0\.0\.53 10\.0\.0\.2\n/);
});

test("a task's service is not started at boot: only behind proven walls, once the box gives the login again", async (t) => {
  const w = world(t);
  const unitOf = "manta-ws@a.service";
  const starts = () => w.calls.filter((c) => c === `systemctl start ${unitOf}`).length;
  await w.make("a");
  await w.call("login a", "MARKER-TOKEN\n");
  assert.equal(starts(), 0, "made, not started: a login starts nothing");
  await w.call("start a", ENROL);
  assert.ok(!w.calls.includes(`systemctl enable --quiet ${unitOf}`), "nothing starts it at boot");
  assert.match(w.dropIn("a"), new RegExp(`\\[Unit\\][^[]*ConditionPathExists=${join(w.paths.run, "walls-ok")}\n`));
  // a reboot: /run is gone
  rmSync(join(w.paths.run, "walls-ok"));
  rmSync(join(w.paths.run, "a.json"));
  w.calls.length = 0;
  await assert.rejects(w.call("login a", "MARKER-TOKEN\n"), /not proven/);
  assert.equal(starts(), 0, "a failed proof starts nothing");
  await w.call("probe");
  let loginThere = false;
  w.onCommand = (line) => line === `systemctl start ${unitOf}` && (loginThere = existsSync(join(w.paths.run, "a.json")));
  await w.call("login a", "MARKER-TOKEN\n");
  assert.equal(starts(), 1);
  assert.equal(loginThere, true, "the login is there before the task runs");
  await w.call("rest a --for-ms 9000");
  w.calls.length = 0;
  await w.call("login a", "MARKER-TOKEN\n");
  assert.equal(starts(), 0, "a resting one stays stopped");
});

test("a task's service needs this boot's walls AND its login, also when its held port asks; preparing needs no login", async (t) => {
  const w = world(t);
  const conditions = (name) => w.dropIn(name).split("[Service]")[0].split("\n").filter((l) => l.startsWith("ConditionPathExists="));
  const both = [`ConditionPathExists=${join(w.paths.run, "walls-ok")}`, `ConditionPathExists=${join(w.paths.run, "a.json")}`];
  await w.make("a");
  assert.deepEqual(conditions("a"), both, "made: the port is held, and only these two let a connection start it");
  await w.call("start a", ENROL);
  assert.deepEqual(conditions("a"), both, "running: the same after a reboot, when the login file is gone");
  let prepared;
  w.onCommand = (line) => line === "systemctl start manta-ws@p.service" && (prepared = conditions("p"));
  await w.call("prepare p --image other", JSON.stringify({ ref: "refs/heads/main", download: "d1", sha256: "a".repeat(64), install: "" }));
  assert.deepEqual(prepared, [both[0]]);
});

test("after a restart of the server, nothing is started or woken until the walls are proven again", async (t) => {
  const w = world(t);
  await w.make();
  rmSync(join(w.paths.run, "walls-ok")); // /run is memory only
  await assert.rejects(w.call("start a", ENROL), /not proven/);
  writeFileSync(join(w.paths.run, "walls-ok"), "ok");
  await w.call("start a", ENROL);
  await w.call("rest a --for-ms 1000");
  rmSync(join(w.paths.run, "walls-ok"));
  await assert.rejects(w.call("wake a --limit-ms 60000 --keep-ms 5000"), /not proven/);
  assert.equal((await w.call("get a")).workspace.state, "resting");
  assert.ok(!w.calls.slice(w.calls.findLastIndex((c) => c.startsWith("systemctl stop manta-ws@a"))).some((c) => c.startsWith("systemctl start")));
});

test("uninstall leaves no workspace, unit, user, file or release", async (t) => {
  const w = world(t);
  await w.make("a");
  await w.call("start a", ENROL);
  writeFileSync(join(w.paths.units, "manta-link.service"), "x");
  w.users.add("manta-login");
  assert.deepEqual(await w.call("uninstall"), { uninstalled: true });
  assert.equal(w.users.size, 0);
  assert.deepEqual(readdirSync(w.paths.units), []);
  assert.deepEqual([w.paths.state, w.paths.releases, w.paths.run].map((p) => existsSync(p)), [false, false, false]);
  assert.ok(w.calls.includes("systemctl disable --quiet --now manta-link.service"));
  assert.ok(w.calls.includes("systemctl revert mantaworkspaces.slice"), "the limit set at run time goes too");
});

// the link goes on reading while an uninstall it was asked for runs
test("a reading after the slice is gone sets no limit, which would be left behind", async (t) => {
  const w = world(t);
  rmSync(join(w.paths.units, "mantaworkspaces.slice"));
  await w.call("readings");
  assert.deepEqual(setLimits(w), []);
});

test("uninstall takes away what a cut wall proof left", async (t) => {
  const w = world(t);
  mkdirSync(join(w.paths.units, "manta-ws@probe_.service.d"), { recursive: true });
  writeFileSync(join(w.paths.rootHome, ".manta-probe"), "probe");
  w.users.add("mw-probe_");
  await w.call("uninstall");
  assert.equal(w.users.size, 0);
  assert.deepEqual([readdirSync(w.paths.units), readdirSync(w.paths.rootHome)], [[], []]);
  assert.ok(w.calls.includes("systemctl stop manta-ws@probe_.service"));
});

/** A server with something of everything uninstall takes away. */
async function installed(t) {
  const w = world(t);
  await w.make("a");
  await w.call("start a", ENROL);
  for (const unit of ["manta-expire.timer", "manta-login.socket", "manta-login.service", "manta-link.service"]) writeFileSync(join(w.paths.units, unit), "x");
  w.users.add("manta-login");
  return w;
}
const nothingLeft = (w) => {
  assert.equal(w.users.size, 0);
  assert.deepEqual(readdirSync(w.paths.units), []);
  assert.deepEqual([w.paths.state, w.paths.releases, w.paths.run].map((p) => existsSync(p)), [false, false, false]);
};
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));

for (const busy of ["release", "probe"]) {
  test(`uninstall waits for a running ${busy} before it touches anything`, async (t) => {
    const w = await installed(t);
    let done;
    let removing;
    await fileLock(w.paths.state)(busy, async () => {
      removing = w.call("uninstall").then(() => (done = true));
      await tick();
      assert.ok(!done);
      assert.ok(w.users.has("mw-a"));
      assert.ok(existsSync(join(w.paths.units, "manta-link.service")));
    });
    await removing;
    nothingLeft(w);
  });
}

test("an uninstall that was cut at any of its steps leaves nothing when run again", async (t) => {
  const whole = await installed(t);
  const from = whole.calls.length;
  await whole.call("uninstall");
  const steps = [...new Set(whole.calls.slice(from))];
  assert.ok(steps.length > 8, String(steps.length));
  for (const step of steps) {
    const w = await installed(t);
    w.cutAt = step.replaceAll(whole.paths.units, w.paths.units);
    await assert.rejects(w.call("uninstall"), /cut at/, step);
    w.cutAt = null;
    await w.call("uninstall");
    nothingLeft(w);
  }
});

test("the programs go last: an uninstall that fails on the state folder can be run again", { skip: process.getuid?.() === 0 }, async (t) => {
  const w = await installed(t);
  const stuck = join(w.paths.state, "stuck");
  mkdirSync(stuck);
  mkdirSync(join(stuck, "file"));
  // root writes into a folder whatever its mode: for root what is inside is made immutable instead (a folder: an immutable file makes
  // Node's rm answer ENOTDIR)
  const hold = (on) => (process.getuid() === 0 ? assert.equal(spawnSync("chattr", [on ? "+i" : "-i", join(stuck, "file")]).status, 0) : chmodSync(stuck, on ? 0o500 : 0o700));
  hold(true);
  t.after(() => existsSync(stuck) && hold(false));
  await assert.rejects(w.call("uninstall"), /EACCES|EPERM|ENOTEMPTY/);
  assert.ok(existsSync(join(w.paths.releases, "current")));
  hold(false);
  await w.call("uninstall");
  nothingLeft(w);
  // cut between the state folder and the programs
  mkdirSync(join(w.paths.releases, "r1"), { recursive: true });
  await w.call("uninstall");
  nothingLeft(w);
});

test("the hourly cleanup deletes the lock file of a workspace that is gone", async (t) => {
  const w = world(t);
  await w.make("a");
  await w.make("b");
  await w.call("remove a");
  await w.call("expire");
  assert.deepEqual(readdirSync(w.paths.state).filter((f) => f.startsWith(".ws-")), [".ws-b.lock"]);
});

test("one who waited on a lock file that was deleted still takes turns with the next", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "manta-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = fileLock(dir);
  const events = [];
  let waiter;
  let next;
  await lock("x", async () => {
    waiter = lock("x", async () => events.push("waiter"));
    await tick();
    rmSync(join(dir, ".x.lock"));
    next = lock("x", async () => {
      events.push("next in");
      await tick(400);
      events.push("next out");
    });
    await tick();
  });
  await Promise.all([waiter, next]);
  assert.deepEqual(events, ["next in", "next out", "waiter"]);
});

test("wake cut at the service's start: the new times hold, so expire can't delete a workspace that may be running", async (t) => {
  const w = world(t);
  await w.make();
  await w.call("start a", ENROL);
  await w.call("rest a --for-ms 1000");
  w.cutAt = "systemctl start manta-ws@a.service";
  await assert.rejects(w.call("wake a --limit-ms 60000 --keep-ms 5000"), /cut at/);
  w.cutAt = null;
  w.clock += 2_000; // past the rest's time
  assert.deepEqual((await w.call("expire")).expired, []);
  assert.equal((await w.call("get a")).workspace.state, "running");
});

test("a user that was there before is not ours to take", async (t) => {
  const w = world(t);
  w.users.add("mw-a");
  await assert.rejects(w.make(), /did not make it/);
  await w.call("remove a");
  assert.ok(w.users.has("mw-a"));
});

test("expire: the times are the caller's; a running one is stopped and kept, then deleted", async (t) => {
  const w = world(t);
  await w.make();
  await w.call("start a", ENROL);
  w.clock += 59_999;
  assert.deepEqual((await w.call("expire")).expired, []);
  w.clock += 2;
  assert.deepEqual((await w.call("expire")).expired, ["a"]);
  assert.equal((await w.call("get a")).workspace.state, "resting");
  w.clock += 4_999;
  assert.deepEqual((await w.call("expire")).expired, []);
  w.clock += 2;
  assert.deepEqual((await w.call("expire")).expired, ["a"]);
  assert.equal((await w.call("get a")).workspace, null);
});

// that shell is outside the walls: a task of the same user could take it over (ptrace) and leave them
test("nothing is run as a workspace's user while its processes may be alive: a new code stops it first", async (t) => {
  const w = world(t);
  await w.make();
  await w.call("start a", ENROL);
  const since = async (enrol) => {
    w.calls.length = 0;
    assert.equal((await w.call("start a", enrol)).state, "running");
    return w.calls.map((c) => c.split(" ")[0]);
  };
  const again = await since(ENROL); // the same start, repeated after a lost answer: the task goes on
  assert.ok(!again.includes("runuser") && !again.includes("pkill"), again.join(" "));
  assert.ok(w.calls.includes("systemctl start manta-ws@a.service"));
  const renewed = await since(ENROL.replace("MARKER-CODE", "MARKER-CODE-2"));
  assert.ok(renewed.indexOf("pkill") >= 0 && renewed.indexOf("pgrep") < renewed.indexOf("runuser"), renewed.join(" "));
});

test("each workspace gets a temp folder of its own, gone with it", async (t) => {
  const w = world(t);
  await w.make("a");
  await w.make("b");
  for (const name of ["a", "b"]) assert.equal(statSync(join(w.paths.state, "tmp", name)).mode & 0o7777, 0o1777);
  await w.call("remove a");
  assert.deepEqual(readdirSync(join(w.paths.state, "tmp")), ["b"]);
});

// /dev/full answers every write with "no space left": the record can't be written, as on a full disk
test("full disk: rest stops the processes and reports it; remove still removes", async (t) => {
  const w = world(t);
  await w.make();
  await w.call("start a", ENROL);
  const full = () => symlinkSync("/dev/full", join(w.paths.state, "workspaces/a.json.tmp"));
  full();
  w.calls.length = 0;
  await assert.rejects(w.call("rest a --for-ms 9000"), { code: "ENOSPC" });
  assert.ok(w.calls.some((c) => c.startsWith("pkill -TERM -u mw-a")));
  rmSync(join(w.paths.state, "workspaces/a.json.tmp"), { force: true });
  full();
  assert.deepEqual(await w.call("remove a"), { name: "a", removed: true });
  assert.equal(w.users.size, 0);
  assert.deepEqual(readdirSync(join(w.paths.state, "homes")), []);
  assert.deepEqual(readdirSync(join(w.paths.state, "workspaces")), []);
});

const SPEC = (install) => JSON.stringify({ ref: "refs/remotes/origin/main", download: "d1", sha256: "a".repeat(64), install });
const unitFile = (w, name) => w.calls.includes(`systemctl start manta-ws@${name}.service`);

test("the box's home path leads to a workspace's home, its in-memory secrets folder included", async (t) => {
  const w = world(t);
  await w.call("prepare p --image web", JSON.stringify({ ...JSON.parse(SPEC("")), home: "/home/nina" }));
  await w.call("make a --image web --limit-ms 60000 --keep-ms 5000");
  const binds = w.dropIn("a").split("\n").filter((l) => l.startsWith("BindPaths="));
  assert.deepEqual(binds, [`BindPaths=${join(w.paths.state, "homes/a")}:/home/nina`, "BindPaths=/run/manta-secrets-%N:/home/nina/.manta-secrets"]);
});

test("a task's setup keeps the worker's PATH after a login profile that replaces it, and says when the install failed", async (t) => {
  const w = world(t);
  const home = mkdtempSync(join(tmpdir(), "manta-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // as Debian's /etc/profile does
  writeFileSync(join(home, ".profile"), "PATH=/usr/bin:/bin\n");
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin", "manta-only-pm"), "#!/bin/sh\necho installed\n", { mode: 0o755 });
  const failedFile = join(home, "failed");
  const runSetup = (image, install) => w.call(`prepare p --image ${image}`, SPEC(install)).then(({ setup }) => spawnSync("bash", ["-lc", setup], { env: { HOME: home, PATH: "/usr/bin:/bin", MANTA_WORKER_PATH: `${join(home, "bin")}:/usr/bin:/bin`, MANTA_SETUP_FAILED: failedFile }, encoding: "utf8" }));
  const good = await runSetup("one", "manta-only-pm");
  assert.deepEqual([good.status, good.stdout, existsSync(failedFile)], [0, "installed\n", false]);
  const bad = await runSetup("two", "manta-only-pm && false");
  assert.deepEqual([bad.status, existsSync(failedFile)], [0, true]);
  // a workspace kept from before the update runs a worker that names no marker file
  const { setup } = await w.call("prepare p --image three", SPEC("false"));
  assert.equal(spawnSync("bash", ["-lc", setup], { env: { HOME: home, PATH: "/usr/bin:/bin" } }).status, 0);
});

test("prepare installs as the workspace's user inside its walls, keeps the image and its setup, and leaves no workspace", async (t) => {
  const w = world(t);
  const answer = await w.call("prepare p --image web", SPEC("pnpm install"));
  assert.equal(answer.failed, false);
  assert.match(answer.setup, /pnpm install/);
  assert.ok(unitFile(w, "p"), "the install runs in the workspace's unit");
  assert.ok(!w.calls.some((c) => c.startsWith("bash ") || c.startsWith("pnpm")), "root runs no install of the project");
  assert.deepEqual(w.downloads, [["d1", "a".repeat(64)]]);
  assert.equal(w.users.size, 0);
  assert.deepEqual(readdirSync(join(w.paths.state, "homes")), []);
  assert.deepEqual((await w.call("list")).images, [{ name: "web", setup: answer.setup, failed: false }]);
  // again: only its record, nothing fetched
  assert.equal((await w.call("prepare p --image web", SPEC("pnpm install"))).setup, answer.setup);
  assert.equal(w.downloads.length, 1);
  assert.equal((await w.call("make a --image web --limit-ms 60000 --keep-ms 5000")).state, "made");
  await w.call("drop web");
  assert.deepEqual((await w.call("list")).images, []);
});

test("a failed install is noted and the project prepared without it; any other failure prepares nothing", async (t) => {
  const w = world(t);
  w.cutAt = "systemctl start manta-ws@p.service";
  w.status = 1;
  await assert.rejects(w.call("prepare p --image web", SPEC("npm ci")), /could not be prepared/);
  assert.equal(w.users.size, 0);
  assert.deepEqual((await w.call("list")).images, []);
  w.status = 3;
  assert.deepEqual(await w.call("prepare p --image web", SPEC("npm ci")), { image: "web", setup: "true", failed: true });
  assert.deepEqual((await w.call("list")).images, [{ name: "web", setup: "true", failed: true }]);
});

test("a project's description with anything but a plain branch is refused before anything runs", async (t) => {
  const w = world(t);
  for (const ref of ["main", "refs/heads/a b", "refs/heads/a;id", "refs/heads/a..b", "refs/heads/$(id)"]) {
    await assert.rejects(w.call("prepare p --image web", JSON.stringify({ ref, download: "d", sha256: "a".repeat(64), install: "" })), /can't be used/, ref);
  }
  assert.deepEqual(w.calls, []);
});

test("an image nobody used for 14 days goes", async (t) => {
  const w = world(t);
  await w.call("prepare p --image web", SPEC(""));
  w.clock += 13 * 86_400_000;
  await w.call("expire");
  assert.equal((await w.call("list")).images.length, 1);
  w.clock += 2 * 86_400_000;
  await w.call("expire");
  assert.deepEqual((await w.call("list")).images, []);
});

test("10 GB stay free after the copy", async (t) => {
  const w = world(t);
  w.imageBytes = 41e9; // 50 GB free
  await assert.rejects(w.make(), /10 GB stay free/);
  assert.equal(w.users.size, 0);
  w.imageBytes = 39e9;
  assert.equal((await w.make()).state, "made");
});

const measured = (w) => w.calls.filter((c) => c.startsWith("du ")).length;

test("room names the projects whose copy would leave less than 10 GB, measured once, when each was prepared", async (t) => {
  const w = world(t);
  w.imageBytes = 30e9;
  await w.call("prepare p --image large", SPEC(""));
  w.imageBytes = 2e9;
  await w.call("prepare p --image small", SPEC(""));
  assert.deepEqual(await w.call("room"), { room: 2, max: 2, noDiskFor: [] }); // 50 GB free
  w.free = 39.9e9;
  assert.deepEqual(await w.call("room"), { room: 2, max: 2, noDiskFor: ["large"] });
  await assert.rejects(w.call("make a --image large --limit-ms 60000 --keep-ms 5000"), /not enough free disk/);
  w.free = 40e9;
  assert.deepEqual((await w.call("room")).noDiskFor, []);
  assert.equal((await w.call("make a --image large --limit-ms 60000 --keep-ms 5000")).state, "made");
  assert.equal(measured(w), 2);
});

test("a project prepared by an older release is measured at its first make, also one that is refused", async (t) => {
  const w = world(t);
  const record = join(w.paths.state, "images/proj.json");
  writeFileSync(record, JSON.stringify({ setup: "true", failed: false, usedAt: 7 }));
  w.imageBytes = 41e9; // 50 GB free
  assert.deepEqual((await w.call("room")).noDiskFor, [], "not known yet: as before");
  assert.equal(measured(w), 0, "room measures nothing");
  await assert.rejects(w.make(), /not enough free disk/);
  assert.deepEqual((await w.call("room")).noDiskFor, ["proj"]);
  assert.equal(JSON.parse(readFileSync(record, "utf8")).usedAt, 7);
  await assert.rejects(w.make(), /not enough free disk/);
  assert.equal(measured(w), 1);
});

test("walls that fail the check stop the running tasks and keep their files", async (t) => {
  const w = world(t);
  await w.make("a");
  await w.call("start a", ENROL);
  await w.make("b");
  w.failOnce = "systemctl start manta-ws@probe_.service";
  w.status = 1;
  await assert.rejects(w.call("probe"));
  assert.deepEqual((await w.call("list")).workspaces.map((x) => x.state), ["resting", "resting"]);
  assert.ok(w.calls.includes("systemctl stop manta-ws@a.service"));
  assert.equal(readdirSync(join(w.paths.state, "homes")).length, 2);
});

test("a workspace never started is given its new times and no service", async (t) => {
  const w = world(t);
  await w.make();
  await w.call("rest a --for-ms 9000");
  assert.equal((await w.call("wake a --limit-ms 70000 --keep-ms 5000")).state, "made");
  assert.ok(!unitFile(w, "a"));
});

// ---- a model route in place of the Claude login ----

const KEY = "MARKER-KEY-MARKER-KEY";
const ROUTE = { domain: "models.example.com", path: "/api/v1/chat/completions", headers: { authorization: `Bearer ${KEY}`, "chatgpt-account-id": "MARKER-ACCOUNT" }, provider: "acme", base: "/api/v1" };
const loginFileOf = (w, name = "a") => JSON.parse(readFileSync(join(w.paths.run, `${name}.json`), "utf8"));
const engineConfig = (w, name = "a") => {
  const line = w.dropIn(name).split("\n").find((l) => l.startsWith('Environment="OPENCODE_CONFIG_CONTENT='));
  return line && JSON.parse(JSON.parse(line.slice("Environment=".length).replaceAll("%%", "%")).slice("OPENCODE_CONFIG_CONTENT=".length));
};

test("a route's key goes to the proxy's file only; the engine is pointed at the proxy with the workspace's own placeholder", async (t) => {
  const w = world(t);
  await w.make();
  await w.make("b");
  await w.call("login a", JSON.stringify(ROUTE));
  const { placeholder, ...route } = loginFileOf(w);
  assert.deepEqual(route, { upstream: "https://models.example.com", path: ROUTE.path, headers: ROUTE.headers });
  await w.call("start a", ENROL);
  assert.deepEqual(engineConfig(w), { providers: { acme: { settings: { baseURL: "http://127.0.0.1:8790/api/v1", apiKey: "{file:/home/manta-worker/.manta-model-key}" } } } });
  // written as the workspace's user, into its own home; another workspace has another
  assert.ok(w.inputs.includes(placeholder));
  await w.call("login b", JSON.stringify(ROUTE));
  assert.notEqual(loginFileOf(w, "b").placeholder, placeholder);
  // no key in an argument, a unit or a record; no placeholder in a unit, which anyone on the server can read
  const written = [w.calls.join("\n"), w.dropIn("a"), readFileSync(join(w.paths.state, "workspaces/a.json"), "utf8"), w.inputs.join("\n")].join("\n");
  assert.doesNotMatch(written, /MARKER-(KEY|ACCOUNT)/);
  assert.ok(!w.dropIn("a").includes(placeholder));
  assert.deepEqual((await w.call("list")).knows, ["commands", "routes"]);
});

test("a follow-up may change between Claude and a route, also in a workspace kept from an older release", async (t) => {
  const w = world(t);
  await w.make();
  await w.call("login a", "MARKER-TOKEN\n");
  await w.call("start a", ENROL);
  assert.equal(engineConfig(w), undefined);
  await w.call("rest a --for-ms 9000");
  const record = join(w.paths.state, "workspaces/a.json");
  const { modelKey, ...older } = JSON.parse(readFileSync(record, "utf8"));
  assert.equal(modelKey, true);
  writeFileSync(record, JSON.stringify(older));
  w.inputs.length = 0;
  await w.call("login a", JSON.stringify(ROUTE));
  await w.call("wake a --limit-ms 60000 --keep-ms 5000");
  assert.equal(engineConfig(w).providers.acme.settings.baseURL, "http://127.0.0.1:8790/api/v1");
  assert.deepEqual(w.inputs, [loginFileOf(w).placeholder]);
  await w.call("rest a --for-ms 9000");
  await w.call("login a", "MARKER-TOKEN\n");
  await w.call("wake a --limit-ms 60000 --keep-ms 5000");
  assert.equal(engineConfig(w), undefined);
  assert.equal(loginFileOf(w).token, "MARKER-TOKEN");
});

test("a route with anything but a public name, a plain path and sendable headers is refused without quoting it", async (t) => {
  const w = world(t);
  await w.make();
  const bad = [
    { domain: "localhost" }, { domain: "127.0.0.1" }, { domain: "a.example.com:8443" }, { domain: "u@example.com" },
    { path: "v1" }, { path: "/a/../b" }, { path: "/a b" }, { base: "/x\ny" }, { provider: "{env:HOME}" },
    { headers: {} }, { headers: { authorization: `Bearer ${KEY}\r\nx: y` } }, { headers: { "bad header": KEY } },
  ];
  for (const change of bad) {
    await assert.rejects(w.call("login a", JSON.stringify({ ...ROUTE, ...change })), (e) => e.message === "the model route can't be used", JSON.stringify(change));
  }
  await assert.rejects(w.call("login a", `{"headers":"${KEY}`), (e) => !e.message.includes("MARKER"));
  assert.ok(!existsSync(join(w.paths.run, "a.json")));
});

test("the engine calls a route as it must from its first call on, and the Claude add-on takes none of it for Claude's", async (t) => {
  const w = world(t);
  await w.make();
  await w.call("login a", JSON.stringify({ ...ROUTE, transport: "http", encoding: "zstd" }));
  await w.call("start a", ENROL);
  const { transport, encoding } = engineConfig(w).providers.acme.settings;
  assert.deepEqual([transport, encoding], ["http", "zstd"]);
  assert.doesNotMatch(w.dropIn("a"), /MANTA_CLAUDE_LOGIN_PROXY/);
  for (const bad of [{ transport: "websocket" }, { encoding: "gzip" }]) await assert.rejects(w.call("login a", JSON.stringify({ ...ROUTE, ...bad })), /can't be used/);
});

test("a running workspace is never given a login for another address, only a renewed one for its own", async (t) => {
  const w = world(t);
  await w.make();
  await w.call("login a", JSON.stringify(ROUTE));
  await w.call("start a", ENROL);
  const renewed = { ...ROUTE, headers: { authorization: "Bearer MARKER-RENEWED" } };
  assert.equal((await w.call("login a", JSON.stringify(renewed))).login, true);
  for (const next of [JSON.stringify({ ...ROUTE, domain: "other.example.com" }), JSON.stringify({ ...ROUTE, path: "/v2" }), "MARKER-TOKEN\n"]) {
    assert.equal((await w.call("login a", next)).login, false);
    assert.deepEqual([loginFileOf(w).upstream, loginFileOf(w).headers], ["https://models.example.com", renewed.headers]);
  }
});
