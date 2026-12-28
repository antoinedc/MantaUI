// The success check of docs/superpowers/specs/2026-12-20-job-cache-1h-after-first-pause.md (US-5), on a fixture fingerprint log.
// Expected numbers are worked out by hand in the comments, not read back from the code.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderPauseCacheReport, summarizePauseCache } from "./pauseCacheReport.mjs";

const MIN = 60_000;
/** One fingerprint line of a successful Anthropic request. ttl: "5m" (no ttl on the wire) or "1h". */
const req = (sid, minute, { cr = 0, cw = 0, ttl = "5m", s = 200 } = {}) => ({
  sid, t: minute * MIN, prov: "anthropic", model: "claude-opus-5-5", kind: "primary", ttl: [ttl === "1h" ? "1h" : "default"], out: { s, cr, cw, in: 2 },
});

// "job-a": a 5-minute job. Requests at minute 0 (writes 1000), 1 (reads 1000, writes 100), then a 10-minute pause: minute 11 rewrites (writes 1100, reads 0).
// "job-b": paused once at minute 20 -> rewrite on a 5m request, then switched: minute 21 is 1h; a 15-minute pause: minute 36 READS (1h cache kept).
// "job-c": a job that never pauses.
// "chat": a conversation (not background): its pause rewrite must not count.
const LOG = [
  req("job-a", 0, { cw: 1000 }), req("job-a", 1, { cr: 1000, cw: 100 }), req("job-a", 11, { cw: 1100 }),
  req("job-b", 0, { cw: 2000 }), req("job-b", 20, { cw: 2000 }), req("job-b", 21, { cr: 2000, cw: 50, ttl: "1h" }), req("job-b", 36, { cr: 2050, cw: 10, ttl: "1h" }),
  req("job-c", 0, { cw: 500 }), req("job-c", 2, { cr: 500, cw: 20 }), req("job-c", 4, { cr: 520, cw: 20 }),
  req("chat", 0, { cw: 3000, ttl: "1h" }), req("chat", 30, { cw: 3000, ttl: "1h" }),
  req("job-a", 12, { cw: 5, s: 400 }), // a failed request: not counted as a request, but the 400 is
];
const background = (sid) => sid !== "chat";

describe("summarizePauseCache", () => {
  const r = summarizePauseCache(LOG, { isBackground: background });

  test("counts only successful background requests, and the 400s separately", () => {
    // job-a 3 + job-b 4 + job-c 3 = 10 requests; the conversation's 2 and the failed one are not in it
    assert.equal(r.requests, 10);
    assert.equal(r.sessions, 3);
    assert.equal(r.http400, 1);
  });

  test("a pause rewrite: 5-60 minutes since the session's previous request, and it wrote more than it read", () => {
    // job-a minute 11 (gap 10, cw 1100 > cr 0) and job-b minute 20 (gap 20, cw 2000 > 0). job-b minute 36 has a 15-minute gap but READS: not a rewrite.
    assert.equal(r.pauseRewrites, 2);
    assert.equal(r.pauseRewriteTokens, 3100);
    assert.equal(r.rewritesPer1000, 200); // 2 of 10 requests
  });

  test("a rewrite 5 minutes or less after the previous request, or more than 60 minutes after it, is not a pause rewrite", () => {
    const lines = [
      req("a", 0, { cw: 100 }), req("a", 5, { cw: 100 }), // exactly 5 minutes: the cache was still warm
      req("b", 0, { cw: 100 }), req("b", 61, { cw: 100 }), // over an hour: the 1-hour cache cannot cover it either
      req("c", 0, { cw: 100 }), req("c", 60, { cw: 100 }), // exactly 60 minutes: counts
    ];
    assert.equal(summarizePauseCache(lines).pauseRewrites, 1);
  });

  test("weighted cache cost per request: writes x1.25 (5 minutes) or x2 (1 hour, by the lifetime the request recorded), reads x0.1", () => {
    // job-a: 1000*1.25 + (1000*.1 + 100*1.25) + 1100*1.25            = 1250 + 225 + 1375 = 2850
    // job-b: 2000*1.25 + 2000*1.25 + (2000*.1 + 50*2) + (2050*.1 + 10*2) = 2500 + 2500 + 300 + 225 = 5525
    // job-c: 500*1.25 + (500*.1 + 20*1.25) + (520*.1 + 20*1.25)       = 625 + 75 + 77 = 777
    assert.equal(r.weightedCost, 2850 + 5525 + 777);
    assert.equal(r.weightedPerRequest, (2850 + 5525 + 777) / 10);
  });

  test("a session switched when a 1h request follows a request of the same session without 1h; a session that was 1h from its first request did not", () => {
    assert.equal(r.switchedSessions, 1); // job-b only
  });

  test("failure signal: requests that rewrote after a pause of under an hour although the session's previous request was written for 1h", () => {
    assert.equal(r.rewritesDespiteOneHour, 0);
    const bad = summarizePauseCache([...LOG, req("job-b", 50, { cw: 2100, ttl: "1h" })], { isBackground: background });
    assert.equal(bad.rewritesDespiteOneHour, 1, "job-b minute 50: 14 minutes after a 1h request, and it wrote everything again");
  });

  test("no lines, or no background request: zeros, never NaN", () => {
    for (const lines of [[], [req("chat", 0, { cw: 1 })]]) {
      const z = summarizePauseCache(lines, { isBackground: background });
      assert.equal(z.requests, 0);
      assert.equal(z.rewritesPer1000, 0);
      assert.equal(z.weightedPerRequest, 0);
    }
  });

  test("lines without a result (the response never ended) and other providers are left out", () => {
    const noOut = { ...req("job-a", 40, { cw: 9 }), out: undefined };
    const openai = { ...req("job-a", 41, { cw: 9 }), prov: "openai" };
    const z = summarizePauseCache([...LOG, noOut, openai], { isBackground: background });
    assert.equal(z.requests, 10);
  });
});

describe("renderPauseCacheReport", () => {
  test("prints the three numbers of the spec and the guardrail counts, one per line", () => {
    const text = renderPauseCacheReport(summarizePauseCache(LOG, { isBackground: background })).join("\n");
    assert.match(text, /pause rewrites per 1,000 requests: 200\.0/);
    assert.match(text, /weighted cache cost per request: 915\.2 /);
    assert.match(text, /sessions switched to 1 hour: 1/);
    assert.match(text, /HTTP 400: 1/);
    assert.match(text, /rewrote although the previous request was 1 hour: 0/);
  });

  test("says so when there is nothing to report", () => {
    assert.match(renderPauseCacheReport(summarizePauseCache([], {})).join("\n"), /no background requests/);
  });
});

describe("runtime-report section 8", () => {
  const scratch = mkdtempSync(join(tmpdir(), "manta-pausecache-"));
  after(() => rmSync(scratch, { recursive: true, force: true }));
  const here = dirname(fileURLToPath(import.meta.url));
  // The scan tells the sessions apart: "chat" is a root session, "job-a" a child run by a dev agent.
  const scan = {
    start: 0, now: 86_400_000, tools: [], synth: [], sys: [], comp: [], users: [],
    reqs: [{ s: "chat", seq: 1, t: 1_000_000, done: 1_005_000, prov: "anthropic", model: "claude-opus-5-5", agent: "build", in: 1, out: 1, rd: 0, wr: 0, cost: 0, tools: [] }],
    sess: { chat: { p: null, meta: "{}" }, "job-a": { p: "chat", agent: "agent-dev", meta: "{}" } },
  };

  test("the section prints the numbers for background sessions only (the scan decides which sessions those are)", () => {
    const scanFile = join(scratch, "scan.json");
    const fpFile = join(scratch, "fp.jsonl");
    writeFileSync(scanFile, JSON.stringify(scan));
    // job-a: minute 0 writes 1000; minute 10 rewrites 1000 (a pause rewrite). The chat's pause rewrite must not count.
    const lines = [req("job-a", 0, { cw: 1000 }), req("job-a", 10, { cw: 1000 }), req("chat", 0, { cw: 9000 }), req("chat", 30, { cw: 9000 })];
    writeFileSync(fpFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const out = execFileSync(process.execPath, [join(here, "runtime-report.mjs"), scanFile, "--fingerprints", fpFile], { encoding: "utf8" });
    const sec = out.slice(out.indexOf("8. Background work"));
    assert.match(sec, /2 successful background requests in 1 sessions/);
    assert.match(sec, /pause rewrites per 1,000 requests: 500\.0 \(1 rewrites/);
    assert.match(sec, /weighted cache cost per request: 1250\.0 /); // (1000 + 1000) * 1.25 / 2
  });
});

// Who is background work: the same metadata test as the cache rule itself (no parent, not marked internal, not a housekeeping
// agent = a conversation), not the report's spend "kind". And the log coverage a verdict needs before it can be trusted.
describe("runtime-report section 8: classification by session metadata, and log coverage", () => {
  const scratch = mkdtempSync(join(tmpdir(), "manta-pausecache-meta-"));
  after(() => rmSync(scratch, { recursive: true, force: true }));
  const here = dirname(fileURLToPath(import.meta.url));
  const section = (sess, lines) => {
    const scanFile = join(scratch, "scan.json");
    const fpFile = join(scratch, "fp.jsonl");
    writeFileSync(scanFile, JSON.stringify({ start: 0, now: 86_400_000, tools: [], synth: [], sys: [], comp: [], users: [], reqs: [], sess }));
    writeFileSync(fpFile, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const out = execFileSync(process.execPath, [join(here, "runtime-report.mjs"), scanFile, "--fingerprints", fpFile], { encoding: "utf8" });
    return out.slice(out.indexOf("8. Background work"));
  };

  test("a root housekeeping-agent session is background; a root session that only carries a routine id is a conversation", () => {
    const sess = {
      titler: { p: null, agent: "title", meta: "{}" },
      routine: { p: null, agent: "build", meta: JSON.stringify({ manta: { routineId: "r1" } }) },
      hidden: { p: null, agent: "build", meta: JSON.stringify({ manta: { internal: true } }) },
    };
    const sec = section(sess, [req("titler", 0, { cw: 100 }), req("titler", 1, { cr: 100 }), req("routine", 0, { cw: 100 }), req("hidden", 0, { cw: 100 })]);
    assert.match(sec, /3 successful background requests in 2 sessions/); // titler 2 + hidden 1
  });

  test("prints the period the log covers and what it could not classify", () => {
    const sess = { job: { p: "x", agent: "agent-dev", meta: "{}" } };
    // minute 0 = 1970-01-01T00:00, minute 90 = 01:30. "gone" is not in the scan: 2 requests of 1 session.
    const sec = section(sess, [req("job", 0, { cw: 100 }), req("gone", 30, { cw: 100 }), req("gone", 90, { cw: 100 })]);
    assert.match(sec, /log covers 1970-01-01T00:00 to 1970-01-01T01:30 UTC/);
    assert.match(sec, /2 successful requests in 1 sessions are not in the scan and are left out/);
    assert.match(sec, /1 successful background requests in 1 sessions/);
  });

  test("when nothing can be classified, it says so beside the empty result", () => {
    const sec = section({}, [req("gone", 0, { cw: 100 })]);
    assert.match(sec, /no background requests/);
    assert.match(sec, /1 successful requests in 1 sessions are not in the scan/);
  });
});
