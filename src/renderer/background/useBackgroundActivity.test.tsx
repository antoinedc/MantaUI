// @vitest-environment jsdom
//
// The chat panel's background hook, on its own: a focused topic searches older pages until it finds one of its receipts or the history
// ends (never a fixed number of pages), never asks for the same cursor twice, says a stalled search in words with "Try again", and
// shows only neutral totals for failures until it knows whose they are — without ever listing another topic's receipts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { resetBackgroundStore } from "./backgroundStore";
import { failedDelivery, page, postedCheck, receipt, T0 } from "./fixtures";
import { useBackgroundActivity } from "./useBackgroundActivity";
import type { Receipt } from "../../shared/backgroundTypes";

type Ask = { sessionId: string | null; before?: string };
type Props = { selectedTopicId: string | null; isActive?: boolean };

function Probe({ selectedTopicId, isActive = true }: Props) {
  const bg = useBackgroundActivity({ sessionId: "ses_a", enabled: true, isActive, messages: [], selectedTopicId });
  return <div>{bg.node}</div>;
}

let h: Harness | null = null;
let asked: Ask[] = [];
beforeEach(() => {
  resetBackgroundStore();
  asked = [];
});
afterEach(() => {
  h?.unmount();
  h = null;
  resetBackgroundStore();
});

const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
const settle = async () => {
  for (let i = 0; i < 40; i++) await h!.flush();
};
const open = async () => {
  const d = q('[data-testid="background-disclosure"] > details') as HTMLDetailsElement;
  await act(async () => {
    d.open = true;
    d.dispatchEvent(new Event("toggle"));
  });
  await h!.flush();
};

/** A history of `n` one-receipt pages (cursor c1…c{n-1}); `make(i)` makes page i's receipt, 0 = the newest. */
function history(n: number, make: (i: number) => Receipt, over: (i: number) => Partial<Extract<ReturnType<typeof page>, { ok: true }>> = () => ({})) {
  return (i: { before?: string }) => {
    const k = i.before ? Number(i.before.slice(1)) : 0;
    return Promise.resolve(page([make(k)], { next: k + 1 < n ? `c${k + 1}` : null, ...over(k) }));
  };
}
const foreign = (i: number): Receipt => postedCheck(`rc_b${i}`, `m_b${i}`, { topicId: "B", origin: "webhook", at: T0 - i * 1000 });
const ownMatch = (i: number): Receipt => postedCheck(`rc_a${i}`, `m_a${i}`, { topicId: "A", origin: "schedule", at: T0 - i * 1000 });

function boot(list: (i: Ask) => Promise<unknown>, extra: Record<string, unknown> = {}) {
  return installMockApi({
    backgroundList: (i: Ask) => {
      asked.push(i);
      return list(i);
    },
    ...extra,
  });
}
const mountProbe = (props: Props) => {
  resetStore();
  h = mount(<Probe {...props} />);
};

describe("a focused topic with no receipt on the first pages", () => {
  it("keeps reading older pages until its receipt is found, however far back — the only way to see its history", async () => {
    const detail = vi.fn(() => Promise.resolve({ ok: true, text: "x" }));
    boot(history(14, (i) => (i === 12 ? ownMatch(i) : foreign(i))), { backgroundDetail: detail });
    mountProbe({ selectedTopicId: "A" });
    await settle();
    expect(asked.map((a) => a.before)).toEqual([undefined, ...Array.from({ length: 12 }, (_, k) => `c${k + 1}`)]); // 13 pages: past the old cap of 8, and stopped at the match
    expect(q('[data-testid="background-disclosure"]')).not.toBeNull();
    await open();
    expect(qa('[data-testid="background-receipt"]').map((e) => e.getAttribute("data-origin"))).toEqual(["schedule"]);
    expect(h!.text()).not.toContain("Webhook"); // nothing of topic B was drawn on the way
    expect(detail).not.toHaveBeenCalled();
  });

  it("stops at the end of the history when the topic has no receipt at all, and draws nothing", async () => {
    boot(history(11, foreign));
    mountProbe({ selectedTopicId: "A" });
    await settle();
    expect(asked).toHaveLength(11);
    expect(q('[data-testid="background-disclosure"]')).toBeNull();
    expect(h!.text()).not.toContain("Webhook");
  });

  it("never asks for a cursor it has already read: a box that loops back is cut off, and says the history couldn't be read further", async () => {
    // head → c1 → c2 → c1 → …
    boot((i) => Promise.resolve(page([foreign(i.before ? Number(i.before.slice(1)) : 0)], { next: i.before === undefined || i.before === "c2" ? "c1" : "c2" })));
    mountProbe({ selectedTopicId: "A" });
    await settle();
    expect(asked.map((a) => a.before)).toEqual([undefined, "c1", "c2"]);
    expect(q('[data-testid="background-history-cut"]')!.textContent).toMatch(/couldn't be read any further/i);
    expect(q('[data-testid="background-disclosure"]')).not.toBeNull();
    expect(h!.text()).not.toContain("Webhook");
  });
});

describe("a transient read error while searching", () => {
  it("stops, says so outside the closed disclosure with Try again, and the retry carries on to the match", async () => {
    let fail = true;
    const base = history(6, (i) => (i === 4 ? ownMatch(i) : foreign(i)));
    boot((i) => (i.before === "c2" && fail ? Promise.reject(new Error("down")) : base(i)));
    mountProbe({ selectedTopicId: "A" });
    await settle();
    expect(asked.map((a) => a.before)).toEqual([undefined, "c1", "c2"]); // no blind retry loop
    expect(q('[data-testid="background-more-error"]')!.textContent).toMatch(/Couldn't reach the box/);
    expect(q('[data-testid="background-history"]')).toBeNull(); // not inside a closed disclosure
    fail = false;
    await act(async () => [...h!.container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
    await settle();
    expect(q('[data-testid="background-more-error"]')).toBeNull();
    await open();
    expect(qa('[data-testid="background-receipt"]')).toHaveLength(1);
    expect(h!.text()).not.toContain("Webhook");
  });
});

describe("switching the focus while searching", () => {
  it("a search for the old topic stops asking for pages once another topic with receipts is focused", async () => {
    const pending: Array<(v: unknown) => void> = [];
    const base = history(8, (i) => (i === 0 ? ownMatch(0) : foreign(i)));
    boot((i) => (i.before ? new Promise((r) => pending.push(() => r(base(i)))) : base(i)));
    mountProbe({ selectedTopicId: "Z" }); // no receipt of Z anywhere: it searches
    await settle();
    expect(asked.map((a) => a.before)).toEqual([undefined, "c1"]);
    h!.rerender(<Probe selectedTopicId="A" />); // A has a receipt on the first page
    await settle();
    await act(async () => pending[0](undefined));
    await settle();
    expect(asked.map((a) => a.before)).toEqual([undefined, "c1"]); // c2 was never asked for
    expect(q('[data-testid="background-disclosure"]')).not.toBeNull();
  });

  it("switching to a topic with none searches on for that topic, from where the list already is", async () => {
    boot(history(5, (i) => (i === 3 ? postedCheck("rc_c", "m_c", { topicId: "C", origin: "plugin", at: T0 - 3000 }) : i === 0 ? ownMatch(0) : foreign(i))));
    mountProbe({ selectedTopicId: "A" });
    await settle();
    expect(asked).toHaveLength(1);
    h!.rerender(<Probe selectedTopicId="C" />);
    await settle();
    expect(asked.map((a) => a.before)).toEqual([undefined, "c1", "c2", "c3"]);
    await open();
    expect(qa('[data-testid="background-receipt"]').map((e) => e.getAttribute("data-origin"))).toEqual(["plugin"]);
  });
});

describe("a reconnect while searching", () => {
  it("re-reads what is loaded as one fresh list and then carries on searching to the match", async () => {
    const base = history(7, (i) => (i === 5 ? ownMatch(i) : foreign(i)));
    const mock = boot((i) => base(i));
    mountProbe({ selectedTopicId: "A" });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => mock.bus.emitStream({ sub: "resync", sessionId: "", payload: {} }));
    await settle();
    await open();
    expect(qa('[data-testid="background-receipt"]').map((e) => e.getAttribute("data-origin"))).toEqual(["schedule"]);
    expect(h!.text()).not.toContain("Webhook");
    // within the last pass of the search no cursor is asked for twice
    const lastHead = asked.map((a) => a.before).lastIndexOf(undefined);
    const pass = asked.slice(lastHead).map((a) => a.before);
    expect(new Set(pass).size).toBe(pass.length);
  });
});

describe("failures before their topic is known", () => {
  const failedPages = (i: { before?: string }) => {
    const k = i.before ? Number(i.before.slice(1)) : 0;
    return Promise.resolve(page([k === 0 ? postedCheck("rc_a", "m_a", { topicId: "A" }) : failedDelivery(`f${k}`, { topicId: "B" })], { next: k + 1 < 3 ? `c${k + 1}` : null, failed: 2 }));
  };

  it("with older pages unread, the failures are counted as a total across topics, not as 'in other topics'", async () => {
    boot(failedPages);
    mountProbe({ selectedTopicId: "A" });
    await settle(); // the search for A stops at its first page: its match
    const counts = qa('[data-testid="background-failed-count"]').map((e) => e.textContent);
    expect(counts).toEqual(["· 2 not delivered across all topics"]);
  });
});
