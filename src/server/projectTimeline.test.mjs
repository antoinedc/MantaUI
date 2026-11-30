// The facts the project-summary writer is given (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5, AC-5 … AC-10).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  median,
  gapLimit,
  computeRhythm,
  collapseSteers,
  buildTimeline,
  newSinceOf,
  excerptTargets,
  maskIdentifiers,
  cleanExcerpt,
  createUserExcerptReader,
  firstTextOf,
  GAP_MIN_MS,
  GAP_MAX_MS,
} from "./projectTimeline.mjs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = new Date(2026, 10, 30, 12, 0).getTime();
const ev = (over = {}) => ({ kind: "task-ended", at: NOW - HOUR, by: "you", title: "Something", ...over });

test("AC-7 median: odd, even, empty", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.ok(Number.isNaN(median([])));
});

test("AC-7 gapLimit: three times the median gap, clamped to 2 h … 12 h; one event (no gaps) → the shortest", () => {
  const spaced = (gap, n = 6) => Array.from({ length: n }, (_, i) => i * gap);
  assert.equal(gapLimit(spaced(20 * MIN)), GAP_MIN_MS, "3 × 20 min = 1 h → clamped up to 2 h");
  assert.equal(gapLimit(spaced(90 * MIN)), 4.5 * HOUR, "3 × 90 min = 4.5 h, inside the range");
  assert.equal(gapLimit(spaced(10 * HOUR)), GAP_MAX_MS, "3 × 10 h = 30 h → clamped down to 12 h");
  assert.equal(gapLimit([5]), GAP_MIN_MS);
  assert.equal(gapLimit([]), GAP_MIN_MS);
  // the median, not the mean: one huge gap among small ones does not stretch the limit
  assert.equal(gapLimit([0, 20 * MIN, 40 * MIN, 60 * MIN, 5 * DAY]), GAP_MIN_MS);
});

// every 20 minutes for 14 days, ending now
const roundTheClock = () => Array.from({ length: 14 * 72 }, (_, k) => NOW - k * 20 * MIN);

test("AC-5 round the clock: 14 of 14 days, ≥ 20 active hours per day, ONE stretch; an event exactly 24 h ago is this stretch with 72 after it", () => {
  const stamps = roundTheClock();
  const r = computeRhythm(stamps, NOW);
  assert.equal(r.rhythm.activeDays, 14);
  assert.ok(r.rhythm.activeHoursPerDay >= 20, String(r.rhythm.activeHoursPerDay));
  assert.equal(r.rhythm.previousStretchEndedAt, null, "one stretch");
  assert.equal(r.stretchOf(NOW - DAY), "this");
  assert.equal(r.after(NOW - DAY), 72);
  assert.equal(r.after(NOW), 0);
});

// two 2-hour bursts a week (events every 20 min), the newest ending 3.5 days ago — one burst per 24 h bucket
const twiceAWeek = () => {
  const out = [];
  for (const endsDaysAgo of [3.5, 7.5, 10.5, 13.5]) for (let k = 0; k < 6; k++) out.push(NOW - endsDaysAgo * DAY - k * 20 * MIN);
  return out;
};

test("AC-6 twice a week: 4 of 14 days; the newest burst is the current stretch and its last event has 0 after it; the burst a week earlier is 'earlier'", () => {
  const stamps = twiceAWeek();
  const r = computeRhythm(stamps, NOW);
  assert.equal(r.rhythm.activeDays, 4);
  const newest = Math.max(...stamps);
  assert.equal(r.stretchOf(newest), "this");
  assert.equal(r.after(newest), 0);
  assert.equal(r.stretchOf(newest - 20 * MIN), "this", "inside the same burst");
  const weekBefore = stamps.filter((t) => t < NOW - 7 * DAY && t > NOW - 8 * DAY);
  assert.ok(weekBefore.length > 0);
  for (const t of weekBefore) assert.equal(r.stretchOf(t), "earlier");
  assert.equal(r.rhythm.stretchStartedAt, newest - 100 * MIN);
  assert.equal(r.rhythm.previousStretchEndedAt, Math.max(...weekBefore));
});

test("rhythm of an empty project and of a single event", () => {
  const none = computeRhythm([], NOW);
  assert.deepEqual(none.rhythm, { activeDays: 0, activeHoursPerDay: 0, stretchStartedAt: null, previousStretchEndedAt: null });
  assert.equal(none.after(NOW), 0);
  const one = computeRhythm([NOW - HOUR], NOW);
  assert.equal(one.rhythm.stretchStartedAt, NOW - HOUR);
  assert.equal(one.stretchOf(NOW - HOUR), "this");
});

test("AC-8 window and cap: 40 events → the 25 newest, newest first and numbered E1…", () => {
  const events = Array.from({ length: 40 }, (_, i) => ev({ at: NOW - (i + 1) * 5 * MIN, title: `T${i}` }));
  const { timeline } = buildTimeline(events, { now: NOW });
  assert.equal(timeline.length, 25);
  assert.deepEqual(timeline.map((e) => e.n), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.equal(timeline[0].title, "T0");
  assert.equal(timeline[24].title, "T24");
});

test("AC-8 events older than 14 days are never kept; older than 7 days only while fewer than 5 newer events exist", () => {
  const old = (days) => ev({ at: NOW - days * DAY, title: `old${days}` });
  // a quiet project: 2 recent + 3 old ones — all kept (each old one has fewer than 5 newer events)
  const quiet = buildTimeline([ev({ at: NOW - DAY }), ev({ at: NOW - 2 * DAY }), old(8), old(9), old(10), old(15)], { now: NOW }).timeline;
  assert.deepEqual(quiet.map((e) => e.title), ["Something", "Something", "old8", "old9", "old10"], "the 15-day-old one is outside the window");
  // a busy project: 5 recent events → last week's are dropped
  const busy = buildTimeline([...Array.from({ length: 5 }, (_, i) => ev({ at: NOW - (i + 1) * HOUR })), old(8), old(9)], { now: NOW }).timeline;
  assert.equal(busy.length, 5);
  assert.ok(busy.every((e) => !e.title.startsWith("old")));
  // exactly 4 newer → the first old one still fits, the next does not
  const four = buildTimeline([...Array.from({ length: 4 }, (_, i) => ev({ at: NOW - (i + 1) * HOUR })), old(8), old(9)], { now: NOW }).timeline;
  assert.deepEqual(four.map((e) => e.title).filter((t) => t.startsWith("old")), ["old8"]);
});

test("every timeline event carries 'this stretch / earlier' and 'after it: N'; stamps (other activity) count for the rhythm and for N", () => {
  const events = [ev({ kind: "session-started", at: NOW - 15 * MIN, title: "Pricing page" }), ev({ at: NOW - 3 * HOUR, title: "Billing export" })];
  const { timeline, rhythm } = buildTimeline(events, { now: NOW });
  assert.deepEqual(timeline.map((e) => [e.n, e.title, e.stretch, e.after]), [[1, "Pricing page", "this", 0], [2, "Billing export", "this", 1]]);
  assert.equal(rhythm.stretchStartedAt, NOW - 3 * HOUR);
  const withStamps = buildTimeline(events, { now: NOW, stamps: [NOW - 2 * HOUR, NOW - HOUR, NOW - 30 * MIN] }).timeline;
  assert.equal(withStamps[1].after, 4, "three other prompts and the session start came after the billing export");
});

test("an event far from the rest is 'earlier', and a gap longer than the limit ends the stretch", () => {
  const events = [ev({ at: NOW - 10 * MIN, title: "now" }), ev({ at: NOW - 40 * HOUR, title: "long ago" })];
  const { timeline } = buildTimeline(events, { now: NOW });
  assert.equal(timeline[0].stretch, "this");
  assert.equal(timeline[1].stretch, "earlier");
  assert.equal(timeline[1].after, 1);
});

test("owner messages into one session within 10 minutes are ONE steer event, the newest; other sessions and later messages stay apart", () => {
  const steer = (at, sessionId, messageId) => ev({ kind: "steer", at: NOW - at, sessionId, messageId, title: sessionId });
  const out = collapseSteers([steer(30 * MIN, "a", "m1"), steer(25 * MIN, "a", "m2"), steer(20 * MIN, "a", "m3"), steer(2 * HOUR, "a", "m0"), steer(22 * MIN, "b", "mb"), ev({ kind: "task-started" })]);
  const steers = out.filter((e) => e.kind === "steer").map((e) => e.messageId).sort();
  assert.deepEqual(steers, ["m0", "m3", "mb"]);
  assert.equal(out.length, 4);
});

test("newSinceOf lists the events newer than a time; excerptTargets are the newest 6 owner messages that have a session and a message id", () => {
  const events = Array.from({ length: 9 }, (_, i) => ev({ kind: i % 2 ? "steer" : "session-started", at: NOW - (i + 1) * 20 * MIN, sessionId: `s${i}`, messageId: `m${i}` }));
  events.push(ev({ kind: "task-ended", at: NOW - 5 * MIN }), ev({ kind: "steer", at: NOW - 6 * MIN, title: "no ids" }));
  const { timeline } = buildTimeline(events, { now: NOW });
  assert.deepEqual(newSinceOf(timeline, NOW - 70 * MIN).length, 5, "the task end, the no-id steer and three of the first messages");
  const t = excerptTargets(timeline);
  assert.equal(t.length, 6);
  assert.ok(t.every((e) => e.sessionId && e.messageId && ["steer", "session-started"].includes(e.kind)));
  assert.deepEqual(t.map((e) => e.messageId), ["m0", "m1", "m2", "m3", "m4", "m5"], "newest first");
});

// ---- AC-9 / AC-10: the excerpt ----
const cleanScan = async () => ({ clean: true });

test("AC-10 an excerpt is whitespace-collapsed, at most 140 characters, with paths, addresses and e-mail addresses replaced", async () => {
  const long = `rewrite the pricing page so the plans line up\n\nwith the new   tiers ${"and keep going ".repeat(20)}`;
  const out = await cleanExcerpt(long, { scan: cleanScan });
  assert.ok(out.length <= 140, String(out.length));
  assert.ok(out.endsWith("…"));
  assert.doesNotMatch(out, /\n|  /);
  assert.equal(await cleanExcerpt("short and sweet", { scan: cleanScan }), "short and sweet");
  assert.equal(maskIdentifiers("look at /home/dev/app/src/x.ts and ~/notes/a.md or https://example.com/a?b=1 mail me@corp.io"), "look at … and … or … mail …");
  assert.equal(maskIdentifiers("run /clear then and/or stop"), "run /clear then and/or stop", "a lone slash command and 'and/or' are not paths");
  assert.equal(maskIdentifiers("open C:\\Users\\me\\a.txt now"), "open … now");
  assert.equal(await cleanExcerpt("fix /srv/app/config.json please", { scan: cleanScan }), "fix … please");
});

test("AC-9 a message that looks pasted, one the scanner flags, one the scanner cannot check, and an empty one give no excerpt", async () => {
  assert.equal(await cleanExcerpt("x".repeat(1600), { scan: cleanScan }), null, "long = pasted");
  assert.equal(await cleanExcerpt("see:\n```\nnpm ERR!\n```", { scan: cleanScan }), null, "fenced = pasted");
  assert.equal(await cleanExcerpt("my key is abc", { scan: async () => ({ clean: false, hits: [{}] }) }), null, "flagged");
  assert.equal(await cleanExcerpt("hello", { scan: async () => ({ clean: false, unavailable: true }) }), null, "scanner unavailable");
  assert.equal(await cleanExcerpt("hello", { scan: async () => { throw new Error("boom"); } }), null, "scanner threw");
  assert.equal(await cleanExcerpt("   ", { scan: cleanScan }), null);
  // the WHOLE text is scanned, not the 140 characters that would be sent: a secret past the cut still blocks the excerpt
  const seen = [];
  await cleanExcerpt(`${"a".repeat(200)} SECRET`, { scan: async (t) => (seen.push(t), { clean: true }) });
  assert.match(seen[0], /SECRET$/);
});

test("the reader gives an excerpt only for a message the box recorded as the owner's own, from its first text part; it never throws", async () => {
  const msg = (parts) => ({ info: { id: "m1", role: "user" }, parts });
  const reader = (over = {}) =>
    createUserExcerptReader({ getMessage: async () => msg([{ type: "text", text: "stop the passkey part, fix the reset email bug first" }, { type: "text", text: "ATTACHMENT TEXT" }]), isUserAuthored: async () => true, scan: cleanScan, ...over });
  assert.equal(await reader()("ses_a", "m1"), "stop the passkey part, fix the reset email bug first");
  assert.equal(await reader({ isUserAuthored: async () => false })("ses_a", "m1"), null, "not recorded as the owner's");
  assert.equal(await reader({ getMessage: async () => null })("ses_a", "m1"), null);
  assert.equal(await reader({ getMessage: async () => { throw new Error("down"); } })("ses_a", "m1"), null);
  assert.equal(await reader({ getMessage: async () => msg([{ type: "text", text: "synthetic", synthetic: true }]) })("ses_a", "m1"), null, "a synthetic part is not the owner's words");
  assert.equal(await reader()("", "m1"), null);
  assert.equal(firstTextOf(msg([{ type: "file" }, { type: "text", text: "second" }])), "second");
});
