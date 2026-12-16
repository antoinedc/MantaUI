// The join of the request-fingerprint log to the store's cache losses, and the report section built on it.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { attribute, causeOf, defaultFingerprintPaths, loadFingerprints, sectionOf, withEarlier } from "./fingerprint-join.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "manta-fpjoin-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const loss = (s, t, model = "claude-opus-5-5") => ({ r: { s, t, model } });
const line = (sid, t, diff, extra = {}) => ({ sid, t, model: "claude-opus-5-5", diff, ...extra });

describe("attribute", () => {
  test("a loss takes the nearest fingerprint line of its session and model, written shortly after the request began", () => {
    const a = line("s1", 10_500, "system[2]");
    const b = line("s1", 10_900, "tools");
    const [x] = attribute([loss("s1", 10_000)], [b, a]);
    assert.equal(x.line, a);
  });

  test("a line answers one loss only; another session, another model and a line far from the request never match", () => {
    const only = line("s1", 1_000, "seat");
    const res = attribute([loss("s1", 1_000), loss("s1", 1_100)], [only]);
    assert.equal(res[0].line, only);
    assert.equal(res[1].line, null, "the second loss has no line of its own");
    assert.equal(attribute([loss("s2", 1_000)], [only])[0].line, null);
    assert.equal(attribute([loss("s1", 1_000, "claude-sonnet-5-5")], [only])[0].line, null);
    assert.equal(attribute([loss("s1", 1_000 + 61_000)], [only])[0].line, null);
    assert.equal(attribute([loss("s1", 1_000 + 4_000)], [only])[0].line, only, "a line a little before the request began still matches");
    assert.equal(attribute([loss("s1", 1_000 + 6_000)], [only])[0].line, null, "but not one 6 s before it");
  });

  test("the answers keep the order of the losses", () => {
    const l1 = loss("s1", 5_000), l2 = loss("s1", 1_000);
    const [r1, r2] = attribute([l1, l2], [line("s1", 1_100, "a"), line("s1", 5_100, "b")]);
    assert.equal(r1.loss, l1);
    assert.equal(r1.line.diff, "b");
    assert.equal(r2.line.diff, "a");
  });

  test("sectionOf names the section, and a loss with no line says so", () => {
    assert.equal(sectionOf(line("s", 1, "messages", { at: 3 })), "messages");
    assert.equal(sectionOf(null), "no fingerprint");
  });
});

describe("loadFingerprints", () => {
  test("reads the rotated file before the live one, skipping a line that was cut short, and tolerates a missing file", () => {
    const home = join(scratch, "home");
    mkdirSync(join(home, ".manta"), { recursive: true });
    const [old, live] = defaultFingerprintPaths(home);
    writeFileSync(old, `${JSON.stringify(line("a", 1, "none"))}\n`);
    writeFileSync(live, `${JSON.stringify(line("b", 2, "tools"))}\n{"sid":"c","t":\n`);
    assert.deepEqual(loadFingerprints([old, live, join(home, "missing")]).map((l) => l.sid), ["a", "b"]);
  });
});

describe("runtime-report: the section", () => {
  // two chat sessions of Opus: each loses its cache once, 20 s after the previous request (mid-reply)
  const req = (s, seq, t, o) => ({ s, seq, t, done: t + 5_000, prov: "anthropic", model: "claude-opus-5-5", agent: "build", in: 100, out: 10, rd: 0, wr: 0, cost: 0, tools: [], ...o });
  const scan = {
    start: 0,
    now: 86_400_000,
    reqs: [
      req("s1", 1, 1_000_000, { rd: 100_000, wr: 500 }),
      req("s1", 2, 1_020_000, { rd: 0, wr: 100_000 }),
      req("s2", 1, 2_000_000, { rd: 100_000, wr: 500 }),
      req("s2", 2, 2_020_000, { rd: 5_000, wr: 95_000 }),
    ],
    tools: [], synth: [], sys: [], comp: [], users: [],
    sess: { s1: { p: null, meta: "{}" }, s2: { p: null, meta: "{}" } },
  };
  const run = (...args) => execFileSync(process.execPath, [join(HERE, "runtime-report.mjs"), ...args], { encoding: "utf8" });
  const scanFile = join(scratch, "scan.json");
  writeFileSync(scanFile, JSON.stringify(scan));

  test("each loss is counted under the section its request's fingerprint blames; a loss without a line is counted apart", () => {
    const fpFile = join(scratch, "fp.jsonl");
    writeFileSync(fpFile, [line("s1", 1_020_400, "system[2]"), line("s1", 1_000_400, "none")].map((l) => JSON.stringify(l)).join("\n") + "\n");
    const out = run(scanFile, "--fingerprints", fpFile);
    const sec = out.slice(out.indexOf("7. "));
    assert.match(sec, /7\. Cache losses by first differing section/);
    assert.match(sec, /1 of 2 .*matched/);
    assert.match(sec, /a <1m \| chat\s+\| system\[2\]\s+1 /);
    assert.match(sec, /a <1m \| chat\s+\| no fingerprint\s+1 /);
  });

  test("with no fingerprint log the section says how to get one instead of failing", () => {
    const out = run(scanFile, "--fingerprints", join(scratch, "does-not-exist.jsonl"));
    assert.match(out, /7\. Cache losses by first differing section/);
    assert.match(out, /no fingerprint log/i);
  });
});

describe("causeOf: the cause label of a loss", () => {
  const earlier = { proc: 1, gen: 1 };
  test("each section names its cause; tool output pruned is told from other history edits", () => {
    assert.equal(causeOf(line("s", 1, "seat", { from: "a", mv: "load" })), "seat move");
    assert.equal(causeOf(line("s", 1, "tools")), "tools changed");
    assert.equal(causeOf(line("s", 1, "system[3]")), "system block");
    assert.equal(causeOf(line("s", 1, "billing")), "system block");
    assert.equal(causeOf(line("s", 1, "messages", { at: 6, tool: true })), "history edited (tool output pruned)");
    assert.equal(causeOf(line("s", 1, "messages", { at: 0, tool: false })), "history edited (other)");
    assert.equal(causeOf(line("s", 1, "model")), "model or effort change");
    assert.equal(causeOf(line("s", 1, "effort")), "model or effort change");
    assert.equal(causeOf(null), "no fingerprint");
  });

  test("start: a restart or reload when the session had a line from another process or setup, else just the first request seen", () => {
    assert.equal(causeOf(line("s", 2, "start", { proc: 2, gen: 1 }), earlier), "restart / reload");
    assert.equal(causeOf(line("s", 2, "start", { proc: 1, gen: 2 }), earlier), "restart / reload");
    assert.equal(causeOf(line("s", 2, "start", { proc: 1, gen: 1 }), earlier), "first request seen");
    assert.equal(causeOf(line("s", 2, "start", { proc: 1, gen: 1 }), null), "first request seen");
  });

  test("an identical prefix is a parallel request when another request of the session was still waiting, else none-explained", () => {
    assert.equal(causeOf(line("s", 1, "none", { par: 1 })), "parallel request");
    assert.equal(causeOf(line("s", 1, "none")), "none-explained");
  });

  test("withEarlier gives each line the session's previous line of the same kind", () => {
    const a = line("s", 1, "start", { kind: "primary" });
    const b = line("s", 2, "start", { kind: "primary" });
    const c = line("s", 3, "start", { kind: "title" });
    const m = withEarlier([b, c, a]);
    assert.equal(m.get(a), null);
    assert.equal(m.get(b), a);
    assert.equal(m.get(c), null);
  });
});

describe("runtime-report: 7b, no-gap losses by cause (AC7.4)", () => {
  const req = (s, seq, t, o) => ({ s, seq, t, done: t + 5_000, prov: "anthropic", model: "claude-opus-5-5", agent: "build", in: 100, out: 10, rd: 0, wr: 0, cost: 0, tools: [], ...o });
  const scan = {
    start: 0,
    now: 86_400_000,
    reqs: [
      req("s1", 1, 1_000_000, { rd: 100_000, wr: 500 }), req("s1", 2, 1_020_000, { rd: 0, wr: 100_000 }),
      req("s2", 1, 2_000_000, { rd: 100_000, wr: 500 }), req("s2", 2, 2_020_000, { rd: 5_000, wr: 95_000 }),
    ],
    tools: [], synth: [], sys: [], comp: [], users: [],
    sess: { s1: { p: null, meta: "{}" }, s2: { p: null, meta: "{}" } },
  };
  const run = (fps) => {
    const scanFile = join(scratch, "scan7b.json");
    writeFileSync(scanFile, JSON.stringify(scan));
    const fpFile = join(scratch, "fp7b.jsonl");
    writeFileSync(fpFile, fps.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const out = execFileSync(process.execPath, [join(HERE, "runtime-report.mjs"), scanFile, "--fingerprints", fpFile], { encoding: "utf8" });
    return out.slice(out.indexOf("7b. "));
  };

  test("losses under a minute are listed by cause label with the unexplained share; over 25% the largest ones are listed with their lines", () => {
    const out = run([line("s1", 1_020_400, "messages", { at: 6, tool: true }), line("s2", 2_020_400, "none", { proc: 1, gen: 1 })]);
    assert.match(out, /history edited \(tool output pruned\)\s+1 /);
    assert.match(out, /none-explained\s+1 /);
    assert.match(out, /unexplained .*: \d+% of the \$ \(goal: under 25%\)/);
    assert.match(out, /the 20 largest unexplained losses/);
    assert.match(out, /"diff":"none"/);
  });

  test("when every loss has a cause the unexplained share is 0% and no manual list is printed", () => {
    const out = run([line("s1", 1_020_400, "seat", { from: "a", mv: "load" }), line("s2", 2_020_400, "none", { par: 1 })]);
    assert.match(out, /seat move\s+1 /);
    assert.match(out, /parallel request\s+1 /);
    assert.match(out, /unexplained .*: 0% /);
    assert.equal(out.includes("20 largest"), false);
  });
});
