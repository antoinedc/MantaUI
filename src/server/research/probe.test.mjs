// probe.mjs: the verdicts, the runner (a throwing or hanging check never stops the others) and the report. The engine is a fake; nothing touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKS, judge, runProbe, formatReport, exitCodeOf, createProbeEngine, probeChecks } from "./probe.mjs";
import { BUILTIN_SOURCES } from "../../shared/researchSources.mjs";

const search = { kind: "search", source: "hn", query: "q" };

test("the opt-in probe checks one search, one transcript and one short clip, and flags fallback as degraded", async () => {
  const calls = [];
  const engine = {
    search: async (args) => { calls.push(args); return { ok: true, route: "YouTube direct" }; },
    fetch: async (args) => {
      calls.push(args);
      return args.question ? { ok: true, route: "Gemini", tokens: { prompt: 400, total: 420 } } : { ok: true, route: "TranscriptAPI" };
    },
  };
  const results = await runProbe({ engine, checks: probeChecks(true), only: ["youtube"] });
  assert.deepEqual(results.map((r) => r.verdict), ["degraded", "ok", "ok"]);
  assert.deepEqual(calls.map((args) => Object.keys(args)), [["source", "query"], ["url"], ["url", "question", "endSeconds"]]);
  assert.equal(calls[2].endSeconds, 30);
  assert.match(results[2].detail, /400 prompt \/ 420 total tokens/);
});

test("every built-in source except the web has a check, and the two fragile reads are checked on their own", () => {
  const covered = new Set(CHECKS.filter((c) => c.kind === "search").map((c) => c.source));
  for (const s of BUILTIN_SOURCES.filter((b) => b.id !== "web")) assert.ok(covered.has(s.id), `${s.id} has no probe check`);
  assert.ok(CHECKS.some((c) => c.kind === "fetch" && /x\.com/.test(c.url)));
  assert.ok(CHECKS.some((c) => c.kind === "fetch" && /youtube\.com/.test(c.url)));
  assert.equal(new Set(CHECKS.map((c) => c.id)).size, CHECKS.length, "ids are unique");
});

test("judge: results are ok; partial is degraded; nothing found is `empty` (suspicious for a generic query); every failure status is broken", () => {
  assert.deepEqual(judge(search, { ok: true, status: "ok", results: [{ title: "A" }, { title: "B" }] }), { status: "ok", verdict: "ok", detail: "2 results; first: A" });
  const partial = judge(search, { ok: true, status: "partial", results: [], note: "Brave Search couldn't limit this search to x.com" });
  assert.deepEqual([partial.status, partial.verdict], ["partial", "degraded"]);
  assert.match(partial.detail, /couldn't limit/);
  const empty = judge(search, { ok: true, status: "empty", results: [] });
  assert.deepEqual([empty.status, empty.verdict], ["empty", "empty"]);
  for (const status of ["blocked", "rate-limited", "not-configured", "timeout", "failed", "refused"]) {
    assert.deepEqual([judge(search, { ok: false, status, error: "x" }).verdict, judge(search, { ok: false, status, error: "x" }).status], ["broken", status]);
  }
  assert.equal(judge(search, { ok: true, results: [{ title: "A" }] }).verdict, "ok", "an answer with no status field is read as ok");
  assert.equal(judge({ kind: "fetch" }, { ok: true, status: "ok", title: "A talk", sourceId: "src_1" }).detail, 'read "A talk"');
});

test("judge: a check that EXPECTS blocked is `expected` when it is, and broken when it suddenly answers", () => {
  const reddit = { kind: "fetch", expect: "blocked", why: "never read directly" };
  const blocked = judge(reddit, { ok: false, status: "blocked", error: "Reddit doesn't allow reading posts from here" });
  assert.deepEqual([blocked.verdict, blocked.status], ["expected", "blocked"]);
  assert.match(blocked.detail, /never read directly/);
  const answered = judge(reddit, { ok: true, status: "ok", title: "A post" });
  assert.equal(answered.verdict, "broken");
  assert.match(answered.detail, /expected blocked but it answered/);
  assert.equal(judge(reddit, { ok: false, status: "failed", error: "x" }).verdict, "broken", "a different failure is still broken");
});

test("runProbe: runs the checks in order; a check that throws or hangs is broken and the rest still run; `only` picks by id or source", async () => {
  const seen = [];
  const engine = {
    search: async ({ source, query, days }) => {
      seen.push([source, query, days]);
      if (query === "boom") throw new Error("kaboom");
      if (query === "hang") return new Promise(() => {});
      return { ok: true, status: "ok", results: [{ title: source }] };
    },
    fetch: async ({ url }) => ({ ok: false, status: "blocked", error: `no ${url}` }),
  };
  const checks = [{ id: "a", kind: "search", source: "a", query: "fine" }, { id: "b", kind: "search", source: "b", query: "boom" }, { id: "c", kind: "search", source: "c", query: "hang" }, { id: "d (window)", kind: "search", source: "d", query: "fine", days: 30 }, { id: "e", kind: "fetch", url: "https://x.example/" }];
  let t = 0;
  const results = await runProbe({ engine, checks, timeoutMs: 20, now: () => (t += 5) });
  assert.deepEqual(results.map((r) => [r.id, r.verdict, r.status]), [["a", "ok", "ok"], ["b", "broken", "failed"], ["c", "broken", "timeout"], ["d (window)", "ok", "ok"], ["e", "broken", "blocked"]]);
  assert.equal(results[1].detail, "kaboom");
  assert.match(results[2].detail, /no answer within/);
  assert.deepEqual(seen.at(-1), ["d", "fine", 30], "a window is passed on");
  assert.ok(results.every((r) => r.ms >= 0));
  assert.deepEqual((await runProbe({ engine, checks, only: ["d"], timeoutMs: 20 })).map((r) => r.id), ["d (window)"], "by source");
  assert.deepEqual((await runProbe({ engine, checks, only: ["a", "e"], timeoutMs: 20 })).map((r) => r.id), ["a", "e"], "by id");
});

test("formatReport and exitCodeOf: one line per check and a summary naming what needs attention; exit 1 only then", () => {
  const ok = [{ id: "hn", status: "ok", verdict: "ok", detail: "10 results", ms: 120 }, { id: "reddit (read a post)", status: "blocked", verdict: "expected", detail: "by design", ms: 0 }];
  const text = formatReport(ok, { at: "2026-12-09T12:00:00.000Z" });
  assert.match(text, /^Research source probe — 2026-12-09T12:00:00\.000Z\n\nsource\s+status\s+verdict\s+ms\s+detail\n/);
  assert.match(text, /\nhn\s+ok\s+OK\s+120\s+10 results\n/);
  assert.match(text, /1 ok, 1 expected, 0 need attention$/);
  assert.equal(exitCodeOf(ok), 0);
  const bad = [...ok, { id: "youtube (transcript)", status: "blocked", verdict: "broken", detail: "YouTube asked to sign in", ms: 300 }, { id: "x", status: "partial", verdict: "degraded", detail: "thin", ms: 90 }];
  const report = formatReport(bad, { at: "t" });
  assert.match(report, /1 ok, 1 expected, 2 need attention: youtube \(transcript\) blocked; x partial$/);
  assert.equal(exitCodeOf(bad), 1);
  assert.equal(exitCodeOf([]), 0);
});

const reply = (status, headers, body) => {
  const buf = Buffer.from(body ?? "");
  return { status, headers, body: buf, bytes: buf.length };
};

test("the probe's engine runs the REAL outside-query check on every hop: a redirect to an internal host never reaches the transport", async () => {
  const dir = await mkdtemp(join(tmpdir(), "probe-test-"));
  const seen = [];
  const hop = async (req) => {
    seen.push(req.url);
    // the provider answers the (clean, fixed) search with a redirect to an internal host name: a derived request the fixed query list never sees
    if (new URL(req.url).hostname === "hn.algolia.com") return reply(302, { location: "https://db.internal/admin" }, "");
    return reply(200, { "content-type": "application/json" }, JSON.stringify({ hits: [] }));
  };
  try {
    const engine = createProbeEngine({ root: join(dir, "research"), hop, log: { warn: () => {}, info: () => {} } });
    const [r] = await runProbe({ engine, only: ["hn"], checks: CHECKS.filter((c) => c.id === "hn") });
    assert.deepEqual(seen, [`https://hn.algolia.com/api/v1/search?query=${encodeURIComponent("retrieval augmented generation")}&tags=story&hitsPerPage=10`], "only the first request went out");
    assert.equal(r.status, "refused");
    assert.equal(r.verdict, "broken");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reddit and x searches need the box's Brave key: with none, `not-configured` is expected (not broken) and nothing is requested; with one, they search and are judged on their answer", async () => {
  for (const id of ["reddit", "x"]) {
    const check = CHECKS.find((c) => c.id === id);
    assert.deepEqual(check.alsoExpected, ["not-configured"], id);
    assert.match(check.why, /Brave Search key.*BRAVE_SEARCH_API_KEY/);
    const unset = judge(check, { ok: false, status: "not-configured", error: "Reddit search needs a Brave Search key saved as BRAVE_SEARCH_API_KEY in Settings → Secrets" });
    assert.deepEqual([unset.verdict, unset.status], ["expected", "not-configured"]);
    assert.match(unset.detail, /BRAVE_SEARCH_API_KEY/);
    assert.equal(judge(check, { ok: true, status: "ok", results: [{ title: "A post" }] }).verdict, "ok", "an answer with a key is plain ok");
    assert.equal(judge(check, { ok: true, status: "partial", results: [], note: "thin" }).verdict, "degraded");
    assert.equal(judge(check, { ok: false, status: "blocked", error: "Brave Search refused the key" }).verdict, "broken", "a refused key needs attention");
    assert.equal(judge(check, { ok: false, status: "rate-limited", error: "credit" }).verdict, "broken");
  }
  assert.equal(judge({ ...search, alsoExpected: ["not-configured"] }, { ok: false, status: "failed", error: "x" }).verdict, "broken", "only the named status is also expected");
});

test("the probe's engine hands the Brave key to Reddit and X (and no other stored secret); without it nothing goes out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "probe-test-"));
  try {
    const stored = [{ key: "BRAVE_SEARCH_API_KEY", scope: "shared", value: "BSA-probe-key-123456" }, { key: "OTHER_TOKEN", scope: "shared", value: "other-token-value-987654" }];
    const seen = [];
    const hop = async (req) => {
      seen.push(req);
      return reply(200, { "content-type": "application/json" }, JSON.stringify({ query: { search_operators: { applied: true } }, web: { results: [{ title: "A post", url: "https://www.reddit.com/r/x/comments/abc123/a/", description: "d" }] } }));
    };
    const withKey = createProbeEngine({ root: join(dir, "a"), hop, loadSecrets: async () => stored, log: { warn: () => {}, info: () => {} } });
    const [r] = await runProbe({ engine: withKey, checks: CHECKS.filter((c) => c.id === "reddit") });
    assert.deepEqual([r.status, r.verdict], ["ok", "ok"], r.detail);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers["X-Subscription-Token"], "BSA-probe-key-123456");

    seen.length = 0;
    const without = createProbeEngine({ root: join(dir, "b"), hop, loadSecrets: async () => stored.slice(1), log: { warn: () => {}, info: () => {} } });
    const results = await runProbe({ engine: without, checks: CHECKS.filter((c) => c.source === "reddit" && c.kind === "search" || c.id === "x") });
    assert.deepEqual(results.map((x) => [x.id, x.status, x.verdict]), [["reddit", "not-configured", "expected"], ["x", "not-configured", "expected"]]);
    assert.equal(seen.length, 0, "zero outside calls");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
