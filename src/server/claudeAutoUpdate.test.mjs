// The box updates Claude Code by itself in the background. Real detector + real upgradeCli against a fake
// box (access / spawn / registry are stubbed); state and lock files are real, in a throwaway dir.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeAutoUpdate } from "./claudeAutoUpdate.mjs";
import { createCliDetector } from "./cliUpdates.mjs";
import { updateTargetsView } from "./settingsViews.mjs";
import { buildUpdateTargets, describeUpdateBanner } from "../shared/updateTargets.mjs";

const DAY = 24 * 60 * 60 * 1000;
const roots = [];
after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function fakeBox({ current = "2.1.0", latest = "2.1.4", binary = "/home/u/.local/bin/claude", dir } = {}) {
  dir ??= mkdtempSync(join(tmpdir(), "manta-claude-auto-"));
  roots.push(dir);
  const box = {
    dir,
    current,
    latest,
    now: 1_000_000_000,
    upgrades: [], // argv of every upgrade spawned
    recorded: [],
    // what the next upgrade does: "ok" installs `latest`, "fail" exits 1, "noop" exits 0 and changes nothing
    outcome: "ok",
    hold: null, // a promise the upgrade waits for before it exits
    broken: false, // `claude --version` fails
    missing: false, // no binary at all
  };
  const access = async (p) => {
    if (p !== binary || box.missing) throw new Error("ENOENT");
  };
  const spawn = (cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(async () => {
      if (args.includes("--version")) {
        if (box.broken) return child.emit("close", 1);
        child.stdout.emit("data", `${box.current} (Claude Code)`);
        return child.emit("close", 0);
      }
      box.upgrades.push(args.slice(5)); // the command inside runUpgrade's time-limit shell
      await box.hold;
      if (box.outcome === "ok") box.current = box.latest;
      if (box.outcome === "behind") box.current = "2.1.2";
      child.emit("close", box.outcome === "fail" ? 1 : 0);
    });
    return child;
  };
  const env = { HOME: "/home/u", PATH: "/usr/bin" };
  box.create = () => {
    const detector = createCliDetector({ access, spawn, env, fetchJson: async () => ({ version: box.latest }), getNpmGlobalRoot: async () => null });
    // a day later the real detector's 5-minute cache is long gone; the tests move a fake clock, so drop it by hand
    const fresh = { detect: () => (detector.invalidate(), detector.detect()), invalidate: detector.invalidate };
    const auto = createClaudeAutoUpdate({
      detector: fresh,
      record: async (v) => void box.recorded.push(v),
      statePath: join(dir, "state.json"),
      lockPath: join(dir, "upgrade.lock"),
      serverUpdatePidPath: join(dir, "self-update.pid"),
      now: () => box.now,
      upgradeDeps: { access, spawn, env },
      // the spare copy needs real files: claudeUpgradeProcess.test.mjs
      spare: { around: (upgrade) => upgrade(), settle: async () => {}, unsettled: () => false },
      warn: () => {},
    });
    const row = async () => (auto.present(await fresh.detect())).find((t) => t.id === "claude");
    // what the update bar and Settings → About make of the box's answer
    const screen = async () => {
      const check = { available: false, ok: true, targets: [await row()] };
      return {
        bar: describeUpdateBanner(buildUpdateTargets({ serverCheck: check }).filter((t) => t.id !== "server"))?.text ?? null,
        about: updateTargetsView({ check }).targets.find((t) => t.id === "claude"),
      };
    };
    return { ...auto, row, screen };
  };
  return box;
}

test("a newer version is installed at low priority, the version file is refreshed, and the row never asks", async () => {
  const box = fakeBox();
  const auto = box.create();
  const before = await auto.row();
  assert.equal(before.available, false, "not in the update bar");
  assert.equal(before.auto, true);
  const shown = await auto.screen();
  assert.equal(shown.bar, null);
  assert.deepEqual([shown.about.text, shown.about.versionText, shown.about.hasUpdate], ["Updates automatically", "2.1.0 → 2.1.4", false]);

  await auto.tick();
  assert.deepEqual(box.upgrades, [["nice", "-n", "19", "claude", "update"]]);
  assert.deepEqual(box.recorded, ["2.1.4"]);
  const afterwards = await auto.row();
  assert.equal(afterwards.available, false);
  assert.equal(afterwards.auto, undefined, "current: an ordinary up-to-date row");
  assert.equal(existsSync(join(box.dir, "upgrade.lock")), false, "the lock is released");
});

test("the same version runs nothing", async () => {
  const box = fakeBox({ current: "2.1.4" });
  const auto = box.create();
  await auto.tick();
  assert.deepEqual(box.upgrades, []);
  assert.equal((await auto.row()).auto, undefined);
});

test("a failing update is retried once a day; the row shows again after 3 failed days, also across a restart", async () => {
  const box = fakeBox();
  box.outcome = "fail";
  let auto = box.create();
  for (let day = 1; day <= 2; day++) {
    await auto.tick();
    box.now += 60 * 60 * 1000;
    await auto.tick(); // an hour later: nothing
    assert.equal(box.upgrades.length, day);
    assert.equal((await auto.row()).available, false, `still quiet after ${day} failed day(s)`);
    box.now += DAY;
  }
  auto = box.create(); // the server restarted
  await auto.tick();
  assert.equal(box.upgrades.length, 3);
  const row = await auto.row();
  assert.equal(row.available, true, "the ordinary update row is back");
  assert.equal(row.auto, undefined);
  const shown = await auto.screen();
  assert.equal(shown.bar, "Claude Code has an update available");
  assert.equal(shown.about.hasUpdate, true);

  box.outcome = "ok"; // the next day it works: quiet again, and a later release is quiet too
  box.now += DAY;
  await auto.tick();
  box.latest = "2.2.0";
  assert.equal((await auto.row()).available, false);
});

test("an update that exits 0 but leaves the old version counts as failed", async () => {
  const box = fakeBox();
  box.outcome = "noop";
  const auto = box.create();
  for (let day = 0; day < 3; day++, box.now += DAY) await auto.tick();
  assert.equal((await auto.row()).available, true);
});

test("a Homebrew install is left alone and reported as before (manual)", async () => {
  const box = fakeBox({ binary: "/opt/homebrew/bin/claude" });
  const auto = box.create();
  await auto.tick();
  assert.deepEqual(box.upgrades, []);
  const row = await auto.row();
  assert.equal(row.manual, true);
  assert.equal(row.auto, undefined);
});

test("never two at a time: a manual press joins the running background update", async () => {
  const box = fakeBox();
  let release;
  box.hold = new Promise((r) => (release = r));
  const auto = box.create();
  const background = auto.tick();
  while (!box.upgrades.length) await new Promise((r) => setImmediate(r));
  const pressed = auto.update();
  await auto.tick();
  release();
  await background;
  assert.equal((await pressed).ok, true);
  assert.equal(box.upgrades.length, 1);
});

test("waits for another process's upgrade and for a server update, without using up the day", async () => {
  for (const file of ["upgrade.lock", "self-update.pid"]) {
    const box = fakeBox();
    writeFileSync(join(box.dir, file), `${process.pid}\n`); // held by a live process
    const auto = box.create();
    await auto.tick();
    assert.deepEqual(box.upgrades, [], file);
    const pressed = await auto.update();
    assert.equal(pressed.ok, false);
    assert.match(pressed.error, file === "upgrade.lock" ? /already running/ : /server update/);
    rmSync(join(box.dir, file));
    await auto.tick(); // the same day
    assert.equal(box.upgrades.length, 1, file);
  }
});

test("a lock or pid file left by a dead process does not block", async () => {
  const box = fakeBox();
  writeFileSync(join(box.dir, "upgrade.lock"), "999999999\n");
  writeFileSync(join(box.dir, "self-update.pid"), "999999999\n");
  await box.create().tick();
  assert.equal(box.upgrades.length, 1);
});

test("a claude that stops reporting a version counts as failed, keeps the earlier failures and gets its row back", async () => {
  const box = fakeBox();
  box.outcome = "fail";
  const auto = box.create();
  for (let day = 0; day < 2; day++, box.now += DAY) await auto.tick();
  box.broken = true;
  await auto.tick();
  assert.equal(box.upgrades.length, 2, "nothing to run on a broken binary");
  const row = await auto.row();
  assert.deepEqual([row.available, row.ok], [true, true]);
  assert.equal((await auto.screen()).bar, "Claude Code has an update available");

  box.broken = false;
  box.current = box.latest; // repaired by hand: confirmed working and current
  await auto.tick();
  box.latest = "2.2.0";
  assert.equal((await auto.row()).available, false, "quiet again");
});

test("broken on a box that never had a failure: the row is back after 3 days", async () => {
  const box = fakeBox({ current: "2.1.4" });
  const auto = box.create();
  await auto.tick();
  box.broken = true;
  for (let day = 1; day <= 2; day++, box.now += DAY) {
    await auto.tick();
    box.now += 60 * 60 * 1000;
    await auto.tick(); // the same day counts once
    assert.equal((await auto.row()).available, false, `day ${day}`);
  }
  await auto.tick();
  assert.equal((await auto.row()).available, true);
});

test("a claude that was there and is gone gets a row after 3 days, with the install link", async () => {
  const box = fakeBox({ current: "2.1.4" });
  let auto = box.create();
  await auto.tick();
  box.missing = true;
  for (let day = 1; day <= 2; day++, box.now += DAY) await auto.tick();
  assert.equal(await auto.row(), undefined);
  auto = box.create(); // the server restarted
  await auto.tick();
  const { about } = await auto.screen();
  assert.equal(about.text, "Update manually");
  assert.equal((await auto.row()).manualUrl, "https://docs.claude.com/en/docs/claude-code/setup");

  box.missing = false;
  await auto.tick();
  assert.equal((await auto.screen()).about.text, "Up to date");
});

test("a box that never had claude shows nothing", async () => {
  const box = fakeBox();
  box.missing = true;
  const auto = box.create();
  for (let day = 0; day < 4; day++, box.now += DAY) await auto.tick();
  assert.equal(await auto.row(), undefined);
});

test("failures are kept while the latest version is unknown, and by an update that stays behind", async () => {
  const box = fakeBox();
  box.outcome = "fail";
  const auto = box.create();
  for (let day = 0; day < 3; day++, box.now += DAY) await auto.tick();
  const latest = box.latest;
  box.latest = null; // registry unreachable
  await auto.tick();
  box.latest = latest;
  assert.equal((await auto.row()).available, true);

  box.outcome = "behind";
  await auto.update();
  await auto.tick();
  assert.equal((await auto.row()).available, true, "newer, but not current");
});
