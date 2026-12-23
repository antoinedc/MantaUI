// The worker's service definition (v3 plan, U13): static properties of the shipped templates and
// the render from three captured-environment fixtures (systemd with drop-ins, launchd, minimal).
// Captured values can be secrets, so assertions compare NAMES and sha256 HASHES of values: a
// failure prints names and hashes, never a value.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { render, writeDropIns, validateCaptured, freshCaptured } from "./render-worker-unit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const fixture = (name) => JSON.parse(readFileSync(join(HERE, "fixtures", "captured-env", `${name}.json`), "utf8"));
const hash = (s) => createHash("sha256").update(s).digest("hex");
const nonComment = (text, marker) => text.split("\n").filter((l) => !l.trim().startsWith(marker));

const OPTS = { mantaHome: "/opt/manta", nodeBin: "/opt/manta/runtime/node/bin/node", authDir: "/home/fixture/.manta" };

// --- the shipped templates -----------------------------------------------------------------

test("systemd template: no dependency on manta-server, its own restart policy, runs `manta worker run`", () => {
  const lines = nonComment(readFileSync(join(REPO, "scripts/systemd/manta-worker.service"), "utf8"), "#");
  const text = lines.join("\n");
  assert.doesNotMatch(text, /manta-server/, "the worker unit must not name the server at all");
  for (const key of ["BindsTo", "PartOf", "Requires", "Requisite", "Upholds", "Before", "Conflicts"]) {
    assert.doesNotMatch(text, new RegExp(`^\\s*${key}=`, "m"), `${key}= would couple the worker to another unit`);
  }
  assert.match(text, /^Restart=on-failure$/m);
  assert.match(text, /^ExecStart=\S+ \S+\/src\/cli\/manta\.mjs worker run$/m);
  assert.match(text, /^WantedBy=default\.target$/m);
});

test("launchd template: no dependency on the server, its own KeepAlive, runs `manta worker run`", () => {
  const text = readFileSync(join(REPO, "scripts/launchd/com.mantaui.worker.plist"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
  assert.doesNotMatch(text, /com\.mantaui\.server/);
  assert.match(text, /<key>KeepAlive<\/key>/);
  assert.match(text, /<string>worker<\/string>\s*<string>run<\/string>/);
});

test("the templates carry no variable of their own: environment comes only from the capture", () => {
  const unit = readFileSync(join(REPO, "scripts/systemd/manta-worker.service"), "utf8");
  assert.deepEqual(unit.match(/^Environment=.*$/gm), null);
  const plist = readFileSync(join(REPO, "scripts/launchd/com.mantaui.worker.plist"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
  const dict = plist.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)[1];
  assert.equal(dict.replace(/@@CAPTURED_ENVIRONMENT@@/, "").trim(), "");
});

// --- rendering ----------------------------------------------------------------------------

// Parse a rendered systemd unit's [Service] lines into { envNames, envHashes, resources, otherKeys }.
function parseUnit(text) {
  const env = new Map();
  const resources = {};
  const keys = new Set();
  for (const line of nonComment(text, "#")) {
    const m = line.match(/^([A-Za-z]+)=(.*)$/);
    if (!m) continue;
    const [, key, value] = m;
    if (key === "Environment") {
      const kv = JSON.parse(`"${value.slice(1, -1)}"`).replace(/%%/g, "%"); // undo systemd quoting
      const eq = kv.indexOf("=");
      env.set(kv.slice(0, eq), hash(kv.slice(eq + 1)));
    } else if (key === "PrivateTmp" || key.startsWith("Memory")) {
      resources[key] = value;
    }
    keys.add(key);
  }
  return { env, resources, keys };
}

const hashed = (captured) => new Map([["PATH", hash(captured.path)], ...Object.entries(captured.environment).map(([n, v]) => [n, hash(v)])]);

test("systemd + drop-ins fixture: exactly the captured variables (names and value hashes), PATH, PrivateTmp and memory limits", () => {
  const captured = fixture("systemd-dropins");
  const unit = parseUnit(render({ captured, platform: "linux", home: "/home/fixture", ...OPTS }));
  assert.deepEqual([...unit.env].sort(), [...hashed(captured)].sort(), "variable names/hashes differ from the capture");
  assert.deepEqual(unit.resources, { PrivateTmp: "yes", MemoryHigh: "6G", MemoryMax: "8G" });
  // Nothing else is injected: every key in the unit is either the template's own or a captured one.
  const allowed = new Set(["Description", "Documentation", "After", "Wants", "Type", "WorkingDirectory", "ExecStart", "Environment",
    "PrivateTmp", "MemoryHigh", "MemoryMax", "Restart", "RestartPreventExitStatus", "RestartSec", "TimeoutStopSec", "WantedBy"]);
  assert.deepEqual([...unit.keys].filter((k) => !allowed.has(k)), []);
});

test("minimal fixture: PATH only, PrivateTmp=no, no memory limit lines", () => {
  const captured = fixture("minimal");
  const unit = parseUnit(render({ captured, platform: "linux", ...OPTS }));
  assert.deepEqual([...unit.env], [...hashed(captured)]);
  assert.deepEqual(unit.resources, { PrivateTmp: "no" });
});

test("launchd fixture: exactly the captured variables, XML-escaped, and nothing injected", () => {
  const captured = fixture("launchd");
  const text = render({ captured, platform: "darwin", home: "/Users/fixture", ...OPTS });
  const dict = text.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)[1];
  const pairs = [...dict.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)].map(([, k, v]) => [
    k,
    hash(v.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")),
  ]);
  assert.deepEqual(pairs.sort(), [...hashed(captured)].sort());
  assert.doesNotMatch(text, /@@/);
});

test("a capture the platform cannot honour is refused, not silently dropped", () => {
  assert.throws(() => render({ captured: fixture("systemd-dropins"), platform: "darwin", home: "/home/fixture", ...OPTS }), /launchd/);
});

test("a capture from another HOME is refused, without printing either", () => {
  assert.throws(
    () => render({ captured: fixture("systemd-dropins"), platform: "linux", home: "/home/someone-else", ...OPTS }),
    (e) => /same HOME/.test(e.message) && !e.message.includes("/home/someone-else") && !e.message.includes("/home/fixture"),
  );
});

test("an invalid capture is refused and the error names fields but never values", () => {
  const bad = fixture("minimal");
  bad.environment = { PATH: "should-not-be-here", "bad name": "fixture-secret-value", GOOD: "fixture-secret-value\nnewline" };
  assert.throws(
    () => validateCaptured(bad),
    (e) => /invalid/.test(e.message) && !e.message.includes("fixture-secret-value"),
  );
});

test("freshCaptured is the installing user's PATH and nothing else", () => {
  const c = freshCaptured({ path: "/usr/bin:/bin" });
  assert.deepEqual(c.environment, {});
  assert.deepEqual(c.dropIns, []);
  assert.equal(c.privateTmp, false);
});

// --- drop-ins -----------------------------------------------------------------------------

test("writeDropIns writes the captured drop-ins verbatim, 0600, under manta-worker.service.d", () => {
  const captured = fixture("systemd-dropins");
  const dir = mkdtempSync(join(tmpdir(), "worker-dropins-"));
  try {
    const names = writeDropIns(captured.dropIns, { unitDir: dir });
    assert.deepEqual(names, captured.dropIns.map((d) => d.name));
    const target = join(dir, "manta-worker.service.d");
    assert.deepEqual(readdirSync(target).sort(), names.slice().sort());
    for (const d of captured.dropIns) {
      assert.equal(hash(readFileSync(join(target, d.name), "utf8")), hash(d.content));
      assert.equal(statSync(join(target, d.name)).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeDropIns refuses a name that could escape the drop-in directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-dropins-"));
  try {
    assert.throws(() => writeDropIns([{ name: "../evil.conf", content: "" }], { unitDir: dir }), /invalid/);
    assert.throws(() => writeDropIns([{ name: "x.txt", content: "" }], { unitDir: dir }), /invalid/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
