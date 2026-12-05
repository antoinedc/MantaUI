import { describe, expect, it } from "vitest";
import type { Answer, Artifact, RequestRow, Work } from "../requests/contracts";
import { auditRequests } from "./fleetAudit.fixture.mjs";
import { isRawMarkdown, plainSentence, selectProjectOutcomes, usableSummary, type SummaryTexts } from "./fleetOutcomes";

// Spec docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md §4. Expected values are the spec's rules and literal worked examples.
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const art = (over: Partial<Artifact> = {}): Artifact => ({ id: "rcp_1", producer: {}, kind: "page", label: "drawer.html", mime: "text/html", size: 10, sha256: "a".repeat(64), expiresAt: null, availability: "available", checkedAt: null, ...over });
const answer = (finding: string, over: Partial<Answer> = {}, completedAt: number | null = NOW - 3 * MIN): Answer => ({
  id: "ans_1", requestRevision: 1, finding,
  sources: [{ sessionId: "ses", messageId: "msg", partId: "prt", start: 0, end: finding.length, sourceCreatedAt: null, sourceCompletedAt: completedAt }],
  observedAt: NOW - 2 * MIN, recordedAt: NOW - 2 * MIN, artifacts: [], ...over,
});
let n = 0;
const row = (slug: string, currentAnswer: Answer | null, over: Partial<RequestRow> = {}): RequestRow => ({
  request: { projectSlug: slug, requestId: `req_${++n}` }, recordRevision: 1, requestRevision: 1, title: `A historical ask ${n}`,
  source: { sessionId: "ses", span: { userMessageId: `msg_${n}`, start: 0, end: 3, quote: `ask ${n}` }, createdAt: NOW - DAY },
  state: "answer_available", currentAnswer, attempts: { count: 0, current: [] }, updatedAt: NOW - n * 1000, sourceAvailable: true, ...over,
});
const work = (over: Partial<Work> = {}): Work => ({ running: [], finishedCount: 0, latestCodeVersion: null, latestReport: null, unknownStart: false, ...over });
const blocks = (...slugs: string[]) => new Map<string, SummaryTexts | null>(slugs.map((s) => [s, null]));
const select = (rows: RequestRow[], summaries = blocks("alder"), canLink: (a: Artifact) => boolean = () => true) => selectProjectOutcomes({ rows, now: NOW, summaries, canLink });

describe("plainSentence / isRawMarkdown", () => {
  it("takes the first sentence of a plain one-paragraph finding", () => {
    expect(plainSentence("Alpha has the most rows. Alpha appears twice; Beta appears once.")).toBe("Alpha has the most rows.");
    expect(plainSentence("  The drawer   shows every change \t in order  ")).toBe("The drawer shows every change in order");
  });
  it("refuses raw Markdown, retry chatter, several paragraphs, empty and over-long text", () => {
    for (const raw of ["## Summary\nDone", "- one\n- two", "1. first", "Use `npm test` now", "**Done** and shipped", "see [the report](http://x.y)", "> quoted", "| a | b |", "```js\nx\n```", "It is *really* done"]) {
      expect(isRawMarkdown(raw), raw).toBe(true);
      expect(plainSentence(raw), raw).toBeNull();
    }
    expect(plainSentence("Retrying the export after the first attempt failed")).toBeNull();
    expect(plainSentence("Couldn't confirm this started")).toBeNull();
    expect(plainSentence("error: ENOENT")).toBeNull();
    expect(plainSentence("First paragraph.\n\nSecond paragraph.")).toBeNull();
    expect(plainSentence("One line.\nAnother line.")).toBeNull();
    expect(plainSentence("   ")).toBeNull();
    expect(plainSentence(`${"word ".repeat(60)}end.`)).toBeNull();
  });
  it("does not mistake snake_case, a lone star or a hyphen inside a sentence for Markdown", () => {
    expect(isRawMarkdown("The user_id column is now indexed - queries are faster.")).toBe(false);
    expect(isRawMarkdown("Rated 4.5 stars * the best so far")).toBe(false);
  });
});

describe("selectProjectOutcomes", () => {
  it("gives a project with a block its newest usable answer sentence, the time of the evidence and the first available file", () => {
    const out = select([row("alder", answer("The drawer shows every change in order. More follows.", { artifacts: [art()] }))]);
    const o = out.get("alder")!;
    expect(o.text).toBe("The drawer shows every change in order.");
    expect(o.at).toBe(NOW - 3 * MIN);
    expect(o.kind).toBe("text");
    expect(o.link?.artifact.label).toBe("drawer.html");
    expect(out.size).toBe(1);
  });

  it("is at most one per project however many rows exist, and a scope with no block gets nothing (the page never makes a block from a request)", () => {
    const rows = Array.from({ length: 40 }, (_, i) => row(i % 2 ? "alder" : "box", answer(`Finding number ${i} is a plain sentence.`, {}, NOW - (i + 1) * MIN)));
    const out = select(rows);
    expect([...out.keys()]).toEqual(["alder"]);
    expect(out.get("alder")!.text).toBe("Finding number 1 is a plain sentence."); // the newest of alder's rows
  });

  it("drops evidence older than 7 days, without a usable time, from the future, for an older revision, or from a row that is not an answer", () => {
    const ok = (over: Partial<RequestRow>, a: Answer | null) => select([row("alder", a, over)]).has("alder");
    expect(ok({}, answer("Plain sentence here.", {}, NOW - 6 * DAY))).toBe(true);
    expect(ok({}, answer("Plain sentence here.", {}, NOW - 8 * DAY))).toBe(false);
    expect(ok({}, answer("Plain sentence here.", { observedAt: NaN }, null))).toBe(false);
    expect(ok({}, answer("Plain sentence here.", {}, NOW + 10 * MIN))).toBe(false);
    expect(ok({ requestRevision: 2 }, answer("Plain sentence here.", { requestRevision: 1 }))).toBe(false);
    expect(ok({ state: "awaiting_answer" }, answer("Plain sentence here."))).toBe(false);
    expect(ok({ state: "interrupted" }, answer("Plain sentence here."))).toBe(false);
    expect(ok({}, null)).toBe(false);
    expect(ok({}, answer("Plain sentence here.", { sources: [] }))).toBe(false);
  });

  it("falls back to a fact when the finding is raw Markdown: the file that is ready, else the recorded code version, else nothing", () => {
    const md = "## Result\n- sorted both ways";
    expect(select([row("alder", answer(md, { artifacts: [art({ label: "rows.csv", kind: "file", mime: "text/csv" })] }))]).get("alder")).toMatchObject({ text: "rows.csv is ready.", kind: "facts" });
    const withCode = row("alder", answer(md), { work: work({ latestCodeVersion: { id: "ev", commitSha: "abcdef0123456789", attemptId: null, recordedAt: NOW - 5 * MIN } }) });
    expect(select([withCode]).get("alder")).toMatchObject({ text: "A code version (abcdef0) was recorded.", kind: "facts", at: NOW - 5 * MIN });
    expect(select([row("alder", answer(md))]).has("alder")).toBe(false);
  });

  it("uses the newest report an agent filed (its own first line) when the answer has nothing usable", () => {
    const r = row("alder", null, { state: "awaiting_answer", work: work({ latestReport: { id: "ev_r", label: null, firstLine: "Quote approval rules pass every edge case", agent: "qa", recordedAt: NOW - 9 * MIN } }) });
    expect(select([r]).get("alder")).toMatchObject({ text: "Quote approval rules pass every edge case", kind: "text", at: NOW - 9 * MIN, link: null });
    const raw = row("alder", null, { state: "awaiting_answer", work: work({ latestReport: { id: "ev_r", label: null, firstLine: "## Report", agent: null, recordedAt: NOW - 9 * MIN } }) });
    expect(select([raw]).has("alder")).toBe(false);
  });

  // Spec §4 item 2: the answer to the current revision is the evidence; the row's report is what is used "failing that" (and only for the current revision).
  describe("a report an agent filed, on the Alder fixture", () => {
    const REPORT_AT = NOW - MIN;
    const filed = (firstLine: string): Work => work({ latestReport: { id: "ev_late", label: "milestone", firstLine, agent: "qa", recordedAt: REPORT_AT } });
    /** The fixture's Alder row that has a qualifying plain answer and an available page (booking-review.html, 3 minutes old). */
    const alderRow = (): RequestRow => auditRequests({ requests: 50 })[2];

    it("a later report on the same request does not replace its qualifying answer or hide the file link", () => {
      const rows = auditRequests({ requests: 50 });
      rows[2] = { ...alderRow(), work: filed("Quote approval rules pass every edge case") };
      const o = select(rows).get("alder")!;
      expect(o.text).toBe("The booking review drawer was reviewed for the test target.");
      expect(o.kind).toBe("text");
      expect(o.at).toBe(NOW - 3 * MIN);
      expect(o.link?.artifact.id).toBe("rcp_alder_page");
    });

    it("after the request was revised, a report the box can't place in the new revision is not shown", () => {
      // revision 2: the stored answer is still the one for revision 1, and the only report says nothing about which revision it belongs to
      const revised: RequestRow = { ...alderRow(), requestRevision: 2, work: filed("The old drawer was approved by QA") };
      expect(select([revised]).has("alder")).toBe(false);
      expect(JSON.stringify([...select([revised, ...auditRequests({ requests: 50 }).filter((r) => r.request.projectSlug === "alder").slice(1)]).values()])).not.toContain("old drawer was approved");
      // a new answer for revision 2 that is not usable prose doesn't make the unplaced report current either: the fact stands in
      const answered: RequestRow = { ...revised, currentAnswer: { ...revised.currentAnswer!, requestRevision: 2, finding: "## Result\n- done", artifacts: [] } };
      expect(select([answered]).has("alder")).toBe(false);
    });

    it("still falls back to the report when it can only belong to the current revision (revision 1) and the answer has no usable sentence", () => {
      const noSentence: RequestRow = { ...alderRow(), currentAnswer: { ...alderRow().currentAnswer!, finding: "## Result\n- done" }, work: filed("Quote approval rules pass every edge case") };
      expect(select([noSentence]).get("alder")).toMatchObject({ text: "Quote approval rules pass every edge case", kind: "text", at: REPORT_AT, link: null });
      const awaiting: RequestRow = { ...alderRow(), state: "awaiting_answer", currentAnswer: null, work: filed("Quote approval rules pass every edge case") };
      expect(select([awaiting]).get("alder")).toMatchObject({ text: "Quote approval rules pass every edge case", kind: "text" });
    });
  });

  it("prefers a usable sentence over a fact, even from an older row; the newest usable one wins among sentences", () => {
    const fact = row("alder", answer("- raw", { artifacts: [art({ label: "new.html" })] }, NOW - MIN));
    const old = row("alder", answer("An older plain sentence.", {}, NOW - 2 * DAY));
    const newer = row("alder", answer("A newer plain sentence.", {}, NOW - 3 * MIN));
    expect(select([fact, old, newer]).get("alder")!.text).toBe("A newer plain sentence.");
    expect(select([fact, old]).get("alder")!.text).toBe("An older plain sentence.");
  });

  it("skips an outcome the project's own summary already says, and picks the next distinct one", () => {
    const summaries = new Map<string, SummaryTexts | null>([["alder", { title: "Booking review ready", short: "The booking review screen now shows every status change in order.", details: ["Quote rules are being checked."] }]]);
    const dup = row("alder", answer("The booking review screen shows every status change in order."));
    const sameWords = row("alder", answer("Quote rules are being checked."));
    const distinct = row("alder", answer("Managers can send a request back without leaving the page."), { updatedAt: NOW - 99_000 });
    expect(select([dup, sameWords, distinct], summaries).get("alder")!.text).toBe("Managers can send a request back without leaving the page.");
    expect(select([dup, sameWords], summaries).has("alder")).toBe(false);
  });

  it("draws the link only when it can work on this device and the file is available", () => {
    const rows = [row("alder", answer("The drawer is reviewed.", { artifacts: [art({ id: "gone", availability: "expired" }), art({ id: "ok", label: "ok.html" })] }))];
    expect(select(rows).get("alder")!.link?.artifact.id).toBe("ok"); // the expired one is skipped
    expect(select(rows, blocks("alder"), () => false).get("alder")!.link).toBeNull(); // sentence still stands
    expect(select(rows, blocks("alder"), () => false).get("alder")!.text).toBe("The drawer is reviewed.");
    const expiredOnly = [row("alder", answer("The drawer is reviewed.", { artifacts: [art({ expiresAt: NOW - 1 })] }))];
    expect(select(expiredOnly).get("alder")!.link).toBeNull();
  });

  it("never carries a request's title, quote, revision or state into the outcome", () => {
    const o = select([row("alder", answer("The drawer is reviewed."))]).get("alder")!;
    expect(JSON.stringify({ text: o.text })).not.toMatch(/historical ask|ask \d|revision|answer_available/i);
  });
});

describe("usableSummary (a stored summary that is raw Markdown is never drawn)", () => {
  it("keeps a plain summary, drops a bullet that is Markdown, and refuses one whose title, short text or text is Markdown", () => {
    const plain = { title: "Booking review ready", short: "The review screen shows every change.", text: "The review screen shows every change.", details: ["Plain bullet.", "- nested **list**"] };
    expect(usableSummary(plain)).toEqual({ ...plain, details: ["Plain bullet."] });
    expect(usableSummary({ ...plain, title: "## Booking review" })).toBeNull();
    expect(usableSummary({ ...plain, short: "**Done** and shipped" })).toBeNull();
    expect(usableSummary({ ...plain, text: "see [it](http://x.y)" })).toBeNull();
    expect(usableSummary(null)).toBeNull();
    expect(usableSummary({ title: null, short: null, text: "One plain line." })).toEqual({ title: null, short: null, text: "One plain line." });
  });
});
