// @vitest-environment jsdom
//
// Telling the box which project summaries the owner actually saw (docs/superpowers/specs/2026-11-30-project-summary-relevance.md §5.4, §11.1,
// AC-19 … AC-22, AC-25). The reporter is plain code over injected "is the window visible / focused" reads, the clock and `send`: fake timers only.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SummarySeenReporter, type SeenReport } from "./summarySeen";

const SEC = 1000;
const MIN = 60 * SEC;

const env = { focused: true, visible: true };

function make() {
  const send = vi.fn(async (_items: SeenReport[]): Promise<unknown> => ({ ok: true, recorded: 1, ignored: 0 }));
  const reporter = new SummarySeenReporter({ send, foreground: () => env.visible && env.focused, visible: () => env.visible });
  return { reporter, send };
}
const block = (slug: string, writtenAt: number | null = 100) => ({ slug, writtenAt });
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sentItems = (send: ReturnType<typeof make>["send"]) => send.mock.calls.map((c) => c[0]);
/** After an interruption (the block left the view with less than 2 s counted) nothing is sent; back in view for the full 2 s it is, with the next batch. */
async function reportedOnlyAfterTheFullTwoSeconds(reporter: SummarySeenReporter, send: ReturnType<typeof make>["send"], slug: string, writtenAt: number) {
  reporter.setVisible(slug, false);
  await tick(30 * SEC);
  expect(send).not.toHaveBeenCalled();
  reporter.setVisible(slug, true);
  await tick(2 * SEC + 10 * SEC);
  expect(sentItems(send)).toEqual([[{ slug, writtenAt, via: "view" }]]);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  env.focused = true;
  env.visible = true;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("AC-19 in view, window visible and focused, for 2 seconds", () => {
  it("reports once {slug, writtenAt, via: view} after 2 s of continuous view — not at 1.9 s", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("ronda", 111)]);
    reporter.setVisible("ronda", true);
    await tick(1900);
    await tick(10 * SEC);
    expect(send).not.toHaveBeenCalled();
    reporter.dispose();
  });

  it("sends the report with the next batch (within 10 s)", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("ronda", 111)]);
    reporter.setVisible("ronda", true);
    await tick(2 * SEC);
    expect(send).not.toHaveBeenCalled(); // queued; the batch goes out on its own clock
    await tick(10 * SEC);
    expect(sentItems(send)).toEqual([[{ slug: "ronda", writtenAt: 111, via: "view" }]]);
    await tick(60 * SEC);
    expect(send).toHaveBeenCalledTimes(1);
    reporter.dispose();
  });

  it("a window that is hidden before the 2 s are up reports nothing, and the timer starts over when it is shown again", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a")]);
    reporter.setVisible("a", true);
    await tick(1500);
    env.visible = false;
    reporter.foregroundChanged();
    await tick(5 * SEC);
    env.visible = true;
    reporter.foregroundChanged();
    await tick(1900); // 1.9 s since it came back (3.4 s in view in all): still not enough
    await reportedOnlyAfterTheFullTwoSeconds(reporter, send, "a", 100); // and then the full 2 s
    reporter.dispose();
  });

  it("a window that loses focus resets the timer; so does scrolling the block out and the view changing", async () => {
    for (const interrupt of [
      (r: SummarySeenReporter) => {
        env.focused = false;
        r.foregroundChanged();
      },
      (r: SummarySeenReporter) => r.setVisible("a", false),
      (r: SummarySeenReporter) => r.setBlocks([]),
    ]) {
      env.focused = true;
      const { reporter, send } = make();
      reporter.setBlocks([block("a")]);
      reporter.setVisible("a", true);
      await tick(1900);
      interrupt(reporter);
      await tick(15 * SEC);
      expect(send).not.toHaveBeenCalled();
      reporter.dispose();
    }
  });

  it("after the interruption the full 2 s are needed again, and then it is reported", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 7)]);
    reporter.setVisible("a", true);
    await tick(1900);
    reporter.setVisible("a", false);
    await tick(500);
    reporter.setVisible("a", true);
    await tick(1900);
    await reportedOnlyAfterTheFullTwoSeconds(reporter, send, "a", 7); // another break just before the 2 s: still nothing
    reporter.dispose();
  });

  it("a project with no stored summary (no writtenAt) is never reported", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", null)]);
    reporter.setVisible("a", true);
    await tick(30 * SEC);
    expect(send).not.toHaveBeenCalled();
    reporter.dispose();
  });
});

describe("AC-20 the same version is reported again only after 5 minutes; a new version after its own 2 s", () => {
  it("stays in view: one report, nothing for 5 minutes, then one more", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 5)]);
    reporter.setVisible("a", true);
    await tick(2 * SEC + 10 * SEC);
    expect(send).toHaveBeenCalledTimes(1);
    await tick(4 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    await tick(1 * MIN + 12 * SEC);
    expect(send).toHaveBeenCalledTimes(2);
    expect(sentItems(send)[1]).toEqual([{ slug: "a", writtenAt: 5, via: "view" }]);
    reporter.dispose();
  });

  it("leaving and coming back inside the 5 minutes does not report again before they are over", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 5)]);
    reporter.setVisible("a", true);
    await tick(12 * SEC);
    reporter.setVisible("a", false);
    await tick(30 * SEC);
    reporter.setVisible("a", true);
    await tick(3 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    await tick(2 * MIN);
    await tick(10 * SEC);
    expect(send).toHaveBeenCalledTimes(2);
    reporter.dispose();
  });

  it("a new version (new writtenAt) is reported after its own 2 seconds, inside the 5 minutes", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 5)]);
    reporter.setVisible("a", true);
    await tick(12 * SEC);
    expect(send).toHaveBeenCalledTimes(1);
    reporter.setBlocks([block("a", 6)]);
    await tick(1900);
    await tick(200);
    await tick(10 * SEC);
    expect(sentItems(send).at(-1)).toEqual([{ slug: "a", writtenAt: 6, via: "view" }]);
    expect(send).toHaveBeenCalledTimes(2);
    reporter.dispose();
  });
});

describe("AC-21 a refresh shown while the window is visible is reported at once", () => {
  it("via: refresh, without the 2-second wait (even with the block not in view)", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 5)]);
    reporter.refreshPressed("a");
    reporter.setBlocks([block("a", 6)]);
    await tick(10 * SEC);
    expect(sentItems(send)).toEqual([[{ slug: "a", writtenAt: 6, via: "refresh" }]]);
    reporter.dispose();
  });

  it("the new text arriving while the window is hidden reports nothing until the normal 2-second rule is met", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 5)]);
    reporter.refreshPressed("a");
    env.visible = false;
    reporter.foregroundChanged();
    reporter.setBlocks([block("a", 6)]);
    await tick(30 * SEC);
    expect(send).not.toHaveBeenCalled();
    env.visible = true;
    reporter.foregroundChanged();
    reporter.setVisible("a", true);
    await tick(2 * SEC);
    await tick(10 * SEC);
    expect(sentItems(send)).toEqual([[{ slug: "a", writtenAt: 6, via: "view" }]]);
    reporter.dispose();
  });

  it("a refresh that failed (or an unchanged text) reports nothing, and a later ordinary change is not mistaken for a refresh", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 5)]);
    reporter.refreshPressed("a");
    reporter.setBlocks([block("a", 5)]);
    reporter.refreshFailed("a");
    reporter.setBlocks([block("a", 6)]);
    await tick(30 * SEC);
    expect(send).not.toHaveBeenCalled();
    reporter.dispose();
  });

  it("a refresh report is not followed by a duplicate 'view' report of the same text inside 5 minutes", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 5)]);
    reporter.refreshPressed("a");
    reporter.setBlocks([block("a", 6)]);
    reporter.setVisible("a", true);
    await tick(3 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    reporter.dispose();
  });
});

describe("AC-22 batching: at most one call per 10 s, every pending report, the newest per project", () => {
  it("three reports inside the window go out as ONE call", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a"), block("b"), block("c")]);
    reporter.setVisible("a", true);
    await tick(1 * SEC);
    reporter.setVisible("b", true);
    await tick(1 * SEC);
    reporter.setVisible("c", true);
    await tick(2 * SEC + 20 * SEC);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sentItems(send)[0].map((i) => i.slug).sort()).toEqual(["a", "b", "c"]);
    reporter.dispose();
  });

  it("the newest version of a project replaces an older pending one", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 1)]);
    reporter.setVisible("a", true);
    await tick(2 * SEC);
    reporter.setBlocks([block("a", 2)]);
    await tick(2 * SEC);
    await tick(10 * SEC);
    expect(sentItems(send)).toEqual([[{ slug: "a", writtenAt: 2, via: "view" }]]);
    reporter.dispose();
  });

  it("scrolling through 20 projects quickly reports only the one that stayed in view for 2 s", async () => {
    const { reporter, send } = make();
    const blocks = Array.from({ length: 20 }, (_, i) => block(`p${i}`, 10 + i));
    reporter.setBlocks(blocks);
    for (let i = 0; i < 19; i++) {
      reporter.setVisible(`p${i}`, true);
      await tick(300);
      reporter.setVisible(`p${i}`, false);
    }
    reporter.setVisible("p19", true);
    await tick(2 * SEC);
    await tick(10 * SEC);
    expect(sentItems(send)).toEqual([[{ slug: "p19", writtenAt: 29, via: "view" }]]);
    reporter.dispose();
  });

  it("never more than 50 items in one call; the rest follow in the next", async () => {
    const { reporter, send } = make();
    const blocks = Array.from({ length: 60 }, (_, i) => block(`p${i}`));
    reporter.setBlocks(blocks);
    for (const b of blocks) reporter.setVisible(b.slug, true);
    await tick(2 * SEC + 10 * SEC);
    await tick(10 * SEC);
    expect(sentItems(send).map((x) => x.length)).toEqual([50, 10]);
    reporter.dispose();
  });

  it("closing the view sends what is already pending (it was seen) and clears the timers", async () => {
    const { reporter, send } = make();
    reporter.setBlocks([block("a", 3)]);
    reporter.setVisible("a", true);
    await tick(2 * SEC);
    reporter.dispose();
    expect(sentItems(send)).toEqual([[{ slug: "a", writtenAt: 3, via: "view" }]]);
    await tick(10 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("AC-25 an older box: the call fails quietly once and reporting stops — but only for an unsupported channel", () => {
  const UNSUPPORTED = new Error("unknown rpc channel: agents:project-summary-seen");

  it("an older box (no such channel) stops every later report; nothing throws", async () => {
    const send = vi.fn(async () => {
      throw UNSUPPORTED;
    });
    const reporter = new SummarySeenReporter({ send, foreground: () => true, visible: () => true });
    reporter.setBlocks([block("a", 1), block("b", 1)]);
    reporter.setVisible("a", true);
    await tick(2 * SEC + 10 * SEC);
    expect(send).toHaveBeenCalledTimes(1);
    reporter.setBlocks([block("a", 2), block("b", 1)]);
    reporter.setVisible("b", true);
    await tick(10 * MIN);
    expect(send).toHaveBeenCalledTimes(1);
    reporter.dispose();
  });

  it("a box that answers {ok:false} is not an older box: reporting carries on", async () => {
    const send = vi.fn(async () => ({ ok: false, error: "bad request" }));
    const reporter = new SummarySeenReporter({ send, foreground: () => true, visible: () => true });
    reporter.setBlocks([block("a", 1)]);
    reporter.setVisible("a", true);
    await tick(12 * SEC);
    reporter.setBlocks([block("a", 2)]);
    await tick(12 * SEC);
    expect(send).toHaveBeenCalledTimes(2);
    reporter.dispose();
  });
});

describe("review fix #3: a transport failure keeps the report pending and retries; it never ends reporting", () => {
  it("one rejected call (a laptop waking from sleep, a dropped connection) → the SAME report goes out with the next batch, then nothing more", async () => {
    let n = 0;
    const send = vi.fn(async (_items: SeenReport[]): Promise<unknown> => {
      if (++n === 1) throw new TypeError("Failed to fetch");
      return { ok: true, recorded: 1, ignored: 0 };
    });
    const reporter = new SummarySeenReporter({ send, foreground: () => true, visible: () => true });
    reporter.setBlocks([block("a", 7)]);
    reporter.setVisible("a", true);
    await tick(2 * SEC + 10 * SEC);
    expect(send).toHaveBeenCalledTimes(1);
    await tick(10 * SEC);
    expect(sentItems(send as never)).toEqual([[{ slug: "a", writtenAt: 7, via: "view" }], [{ slug: "a", writtenAt: 7, via: "view" }]]);
    await tick(4 * MIN); // delivered: not sent again (the same version is re-reported only after 5 minutes)
    expect(send).toHaveBeenCalledTimes(2);
    reporter.dispose();
  });

  it("reporting keeps working after the recovery: a new version is reported as usual", async () => {
    let n = 0;
    const send = vi.fn(async (_items: SeenReport[]): Promise<unknown> => {
      if (++n === 1) throw new Error("HTTP 502");
      return { ok: true, recorded: 1, ignored: 0 };
    });
    const reporter = new SummarySeenReporter({ send, foreground: () => true, visible: () => true });
    reporter.setBlocks([block("a", 1)]);
    reporter.setVisible("a", true);
    await tick(12 * SEC);
    await tick(10 * SEC);
    reporter.setBlocks([block("a", 2)]);
    await tick(2 * SEC + 10 * SEC);
    expect(sentItems(send as never).at(-1)).toEqual([{ slug: "a", writtenAt: 2, via: "view" }]);
    expect(send).toHaveBeenCalledTimes(3);
    reporter.dispose();
  });

  it("a report that failed is replaced by a NEWER one for the same project (the newest per project), and merged with the others", async () => {
    let n = 0;
    const send = vi.fn(async (_items: SeenReport[]): Promise<unknown> => {
      if (++n === 1) throw new Error("network down");
      return { ok: true, recorded: 2, ignored: 0 };
    });
    const reporter = new SummarySeenReporter({ send, foreground: () => true, visible: () => true });
    reporter.setBlocks([block("a", 1), block("b", 1)]);
    reporter.setVisible("a", true);
    await tick(12 * SEC); // a: sent, rejected, pending again
    reporter.setBlocks([block("a", 2), block("b", 1)]);
    reporter.setVisible("b", true);
    await tick(2 * SEC); // b reported (queued); a's new version after its own 2 s
    await tick(30 * SEC);
    const second = sentItems(send as never)[1].slice().sort((x, y) => (x.slug < y.slug ? -1 : 1));
    expect(second).toEqual([{ slug: "a", writtenAt: 2, via: "view" }, { slug: "b", writtenAt: 1, via: "view" }]);
    reporter.dispose();
  });

  it("repeated failures back off (10 s, then 20 s, 40 s … at most 2 minutes) instead of hammering a box that is down", async () => {
    const send = vi.fn(async (_items: SeenReport[]): Promise<unknown> => {
      throw new Error("ECONNREFUSED");
    });
    const reporter = new SummarySeenReporter({ send, foreground: () => true, visible: () => true });
    reporter.setBlocks([block("a", 1)]);
    reporter.setVisible("a", true);
    await tick(2 * SEC + 10 * SEC);
    expect(send).toHaveBeenCalledTimes(1);
    await tick(10 * SEC);
    expect(send).toHaveBeenCalledTimes(2);
    await tick(19 * SEC);
    expect(send).toHaveBeenCalledTimes(2);
    await tick(1 * SEC);
    expect(send).toHaveBeenCalledTimes(3);
    await tick(10 * MIN);
    expect(send.mock.calls.length).toBeLessThanOrEqual(3 + 6); // capped at one try per 2 minutes
    expect(send.mock.calls.length).toBeGreaterThan(5);
    reporter.dispose();
  });

  it("closing the view after a failed call hands the still-pending report over one last time, silently — no throw, no retry loop afterwards", async () => {
    const send = vi.fn(async (_items: SeenReport[]): Promise<unknown> => {
      throw new Error("offline");
    });
    const reporter = new SummarySeenReporter({ send, foreground: () => true, visible: () => true });
    reporter.setBlocks([block("a", 1)]);
    reporter.setVisible("a", true);
    await tick(12 * SEC);
    expect(send).toHaveBeenCalledTimes(1);
    reporter.dispose();
    await tick(10 * MIN);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
