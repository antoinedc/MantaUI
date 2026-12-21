// The rules a page's frame and note live by, as logic (HTML artifacts step 1).
import { describe, expect, it } from "vitest";
import { FRAME_MAX_HEIGHT, FRAME_MIN_HEIGHT, agoText, feedbackMessage, heightFromFrameMessage, linkFromFrameMessage, pageSubtitle, sentLine, sharedText, toLine, versionLabel } from "./pageView";

describe("what a page's frame may tell the app", () => {
  it("accepts exactly { open: <http or https address> } and gives the normalised address", () => {
    expect(linkFromFrameMessage({ open: "https://example.com/a?b=1" })).toBe("https://example.com/a?b=1");
    expect(linkFromFrameMessage({ open: "http://example.com" })).toBe("http://example.com/");
  });

  it("drops everything else without a word: other schemes, other shapes, extra keys, non-strings, a huge address", () => {
    for (const open of ["javascript:alert(1)", "file:///etc/passwd", "mailto:a@b.co", "data:text/html,<p>x</p>", "manta://pair", "smb://h/s", "//example.com", "example.com", "", "not a url"]) {
      expect(linkFromFrameMessage({ open }), String(open)).toBeNull();
    }
    expect(linkFromFrameMessage({ open: "https://example.com", extra: 1 })).toBeNull();
    expect(linkFromFrameMessage({ type: "open", url: "https://example.com" })).toBeNull();
    expect(linkFromFrameMessage({ open: 5 })).toBeNull();
    expect(linkFromFrameMessage({ open: ["https://example.com"] })).toBeNull();
    expect(linkFromFrameMessage({})).toBeNull();
    for (const bad of [null, undefined, "https://example.com", 7, ["open", "https://example.com"], true]) expect(linkFromFrameMessage(bad)).toBeNull();
    expect(linkFromFrameMessage({ open: `https://example.com/${"a".repeat(2100)}` })).toBeNull();
  });
});

describe("the height a frame may claim (inline HTML, step 2)", () => {
  it("accepts exactly { height: <finite number ≥ 0> }, rounded up", () => {
    expect(heightFromFrameMessage({ height: 240 })).toBe(240);
    expect(heightFromFrameMessage({ height: 240.2 })).toBe(241);
  });

  it("holds any claim between a floor and a ceiling: a huge or infinite-looking number can't make the card taller than FRAME_MAX_HEIGHT", () => {
    expect(heightFromFrameMessage({ height: 0 })).toBe(FRAME_MIN_HEIGHT);
    expect(heightFromFrameMessage({ height: 1e9 })).toBe(FRAME_MAX_HEIGHT);
    expect(heightFromFrameMessage({ height: Number.MAX_VALUE })).toBe(FRAME_MAX_HEIGHT);
    expect(heightFromFrameMessage({ height: FRAME_MAX_HEIGHT + 1 })).toBe(FRAME_MAX_HEIGHT);
  });

  it("drops everything else: other shapes, extra keys, non-numbers, NaN, Infinity, negatives", () => {
    for (const bad of [{ height: "240" }, { height: NaN }, { height: Infinity }, { height: -1 }, { height: null }, { height: [240] }, { height: 240, open: "https://example.com" }, { h: 240 }, {}, null, undefined, 240, "240", [240]]) {
      expect(heightFromFrameMessage(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("the words of the page panel", () => {
  const NOW = new Date(2026, 11, 20, 12, 0).getTime();
  it("says when a version was made", () => {
    expect(agoText(NOW - 20_000, NOW)).toBe("just now");
    expect(agoText(NOW - 25 * 60_000, NOW)).toBe("25 min ago");
    expect(agoText(NOW - 2 * 3_600_000, NOW)).toBe("2 h ago");
    expect(agoText(new Date(2026, 11, 19, 8, 0).getTime(), NOW)).toBe("yesterday");
  });

  it("writes the subtitle: version, when, who, which task", () => {
    expect(pageSubtitle({ version: 3 }, { createdAt: NOW - 25 * 60_000, agentName: "Product designer", number: 212 }, NOW)).toBe("v3 · 25 min ago · from Product designer · task #212");
    expect(pageSubtitle({ version: 1 }, { createdAt: NOW - 25 * 60_000 }, NOW)).toBe("v1 · 25 min ago");
  });

  it("says where the note goes and where it went", () => {
    const task = { to: "task", running: false, agent: "product-designer", agentName: "Product designer", number: 212, project: "envie" } as const;
    expect(toLine(task, "Envie")).toBe("@product-designer · task #212");
    expect(toLine({ ...task, number: null }, "Envie")).toBe("@product-designer");
    expect(toLine({ to: "project", agent: null, agentName: null, number: null, project: "envie" }, "Envie")).toBe("the Envie chat");
    expect(toLine({ to: "chat", sessionId: "ses_1", agent: null, agentName: null, number: null, project: "envie" }, "Envie")).toBe("the conversation this page was made in");
    expect(sentLine(task, "Envie", { delivery: "steer" })).toBe("Sent to @product-designer · task #212.");
    expect(sentLine(task, "Envie", { delivery: "continue" })).toBe("Sent to @product-designer · task #212. It started a new round.");
    expect(sentLine(task, "Envie", { delivery: "continue-pending" })).toMatch(/will start a new round when the task's current step ends/);
    expect(sentLine({ to: "project", agent: null, agentName: null, number: null, project: "envie" }, "Envie", null)).toBe("Sent to the Envie chat.");
  });

  it("frames the note with the page's name, the version looked at, the latest and the artifact, then the person's own words", () => {
    expect(feedbackMessage({ title: "Onboarding", shown: 3, latest: 3, artifactId: "art_1", text: "  Shorter headline.\n" })).toBe('Feedback on the page "Onboarding" (v3, artifact art_1). Deliver the next version with the same title.\n\nShorter headline.');
    expect(feedbackMessage({ title: "Onboarding", shown: 2, latest: 3, artifactId: "art_1", text: "x" })).toContain("(v2, the latest is v3, artifact art_1)");
    expect(versionLabel(4)).toBe("v4");
  });

  it("words the share outcome: copied or not, with the expiry", () => {
    const at = new Date(2026, 11, 27, 10, 15).getTime();
    expect(sharedText(3, at, true)).toMatch(/^Link copied\. Anyone with it can open this copy of v3 until .*27.*10:15.*Later versions don't change it\.$/);
    expect(sharedText(3, null, false)).toBe("Couldn't copy the link: select it below. Anyone with it can open this copy of v3. Later versions don't change it.");
  });
});
