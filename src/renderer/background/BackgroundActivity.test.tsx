// @vitest-environment jsdom
//
// The three drawings of background receipts: the disclosure beside the chat's cards, the source row of a confirmed input, and the
// same disclosure grouped by project in Fleet. Loading, failure and original-text states are all said in words.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { BackgroundDisclosure, BackgroundInputRow } from "./BackgroundActivity";
import { FleetBackground } from "./FleetBackground";
import { resetBackgroundStore } from "./backgroundStore";
import { inputsByMessageId, summarize } from "./model";
import { cancelledCheck, failedDelivery, foldedCheck, page, postedCheck, T0, waitingCheck } from "./fixtures";
import type { Receipt } from "../../shared/backgroundTypes";

let h: Harness | null = null;
beforeEach(() => {
  resetBackgroundStore();
  resetStore();
});
afterEach(() => {
  h?.unmount();
  h = null;
  resetBackgroundStore();
  vi.unstubAllGlobals();
});

const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
const openDetails = async (el: HTMLElement) => {
  const d = el as HTMLDetailsElement;
  await act(async () => {
    d.open = true;
    d.dispatchEvent(new Event("toggle"));
  });
  await h!.flush();
};

type Over = Partial<React.ComponentProps<typeof BackgroundDisclosure>>;
const disclosure = (items: Receipt[], over: Over & { focus?: string | null; failed?: number } = {}) => {
  const { focus = null, failed = items.filter((r) => r.state === "failed").length, ...rest } = over;
  return (
    <BackgroundDisclosure
      sessionId="ses_a"
      summary={summarize(items, failed, focus)}
      now={T0 + 60_000}
      readError={null}
      onRetryRead={() => {}}
      hasMore={false}
      loadingMore={false}
      moreError={null}
      onLoadOlder={() => {}}
      {...rest}
    />
  );
};

describe("the Background disclosure", () => {
  it("is one closed line: the newest source, outcome and time — the spec's own example", () => {
    installMockApi();
    h = mount(disclosure([cancelledCheck("c1", { at: T0 })]));
    const summary = q('[data-testid="background-summary"]')!;
    expect(summary.textContent).toContain("Background");
    expect(summary.textContent).toContain("Scheduled check · Cancelled before it ran");
    expect(q("time")!.getAttribute("datetime")).toBe(new Date(T0).toISOString());
    expect((q("details") as HTMLDetailsElement).open).toBe(false);
    expect(q('[data-testid="background-history"]')).toBeNull();
  });

  it("says a failure even while closed, in words, and inside the history in red text", () => {
    installMockApi();
    h = mount(disclosure([failedDelivery("f1"), postedCheck("p1", "m1")]));
    expect(q('[data-testid="background-failed-count"]')!.textContent).toBe("· 1 not delivered");
    expect(q('[data-testid="background-disclosure"]')!.getAttribute("data-failed")).toBe("true");
    expect(q('[data-testid="background-summary"]')!.textContent).toContain("Webhook · Not delivered · it was never sent");
  });

  it("a focused topic lists its own and only counts the failures in other topics", async () => {
    installMockApi();
    const items = [failedDelivery("f_b", { topicId: "B" }), postedCheck("p_a", "m1", { topicId: "A" })];
    h = mount(disclosure(items, { focus: "A", failed: 1 }));
    expect(q('[data-testid="background-failed-count"]')!.textContent).toBe("· 1 not delivered in other topics");
    await openDetails(q('[data-testid="background-disclosure"] > details')!);
    expect(qa('[data-testid="background-receipt"]').map((e) => e.getAttribute("data-state"))).toEqual(["posted"]);
  });

  it("a focused topic with nothing of its own still draws, saying so", async () => {
    installMockApi();
    h = mount(disclosure([failedDelivery("f_b", { topicId: "B" })], { focus: "A", failed: 1 }));
    await openDetails(q('[data-testid="background-disclosure"] > details')!);
    expect(h.text()).toContain("No background activity in this topic.");
  });

  it("opens to the history newest first, each receipt closed; opening one reads its original text as plain text", async () => {
    const detail = vi.fn((i: { id: string }) => Promise.resolve({ ok: true, text: i.id === "r2" ? "check <b>the</b> build https://example.com" : "other" }));
    installMockApi({ backgroundDetail: detail });
    h = mount(disclosure([postedCheck("r2", "m2", { at: T0 + 2000 }), cancelledCheck("r1", { at: T0 })]));
    await openDetails(q('[data-testid="background-disclosure"] > details')!);
    const rows = qa('[data-testid="background-receipt"]');
    expect(rows.map((r) => r.getAttribute("data-state"))).toEqual(["posted", "cancelled"]);
    expect(detail).not.toHaveBeenCalled();
    await openDetails(rows[0].querySelector("details")!);
    expect(detail).toHaveBeenCalledWith({ sessionId: "ses_a", id: "r2" });
    const original = rows[0].querySelector<HTMLElement>('[data-testid="background-original"]')!;
    expect(original.textContent).toBe("check <b>the</b> build https://example.com"); // text, not markup, not a link
    expect(original.querySelector("b, a")).toBeNull();
    expect(original.getAttribute("role")).toBe("region");
    expect(original.getAttribute("aria-label")).toBe("Original text of Scheduled check");
    expect(original.tabIndex).toBe(0);
  });

  it("a failed original text says so and 'Try again' reads it again", async () => {
    let fail = true;
    installMockApi({ backgroundDetail: () => (fail ? Promise.reject(new Error("down")) : Promise.resolve({ ok: true, text: "now it loads" })) });
    h = mount(disclosure([postedCheck("r1", "m1")]));
    await openDetails(q('[data-testid="background-disclosure"] > details')!);
    await openDetails(q('[data-testid="background-receipt"] details')!);
    expect(q('[data-testid="background-original-error"]')!.textContent).toMatch(/Couldn't load the original text/);
    fail = false;
    const retry = [...h.container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!;
    await act(async () => retry.click());
    await h.flush();
    expect(q('[data-testid="background-original"]')!.textContent).toBe("now it loads");
    expect(q('[data-testid="background-original-error"]')).toBeNull();
  });

  it("an in-progress input has the pulsing blue dot of the sidebar; a failed one a red dot", () => {
    installMockApi();
    h = mount(disclosure([waitingCheck("w1")]));
    expect(q('[data-testid="background-summary"] [data-testid="session-dot"]')!.getAttribute("data-status")).toBe("run");
    h.unmount();
    h = mount(disclosure([failedDelivery("f1")]));
    expect(q('[data-testid="background-summary"] [data-testid="session-dot"]')).toBeNull();
  });

  it("a read that failed is said outside the closed disclosure, with Try again that retries it; the rows stay", async () => {
    installMockApi();
    const retry = vi.fn();
    h = mount(disclosure([cancelledCheck("c1")], { readError: "Background activity is unavailable right now.", onRetryRead: retry }));
    expect(q('[data-testid="background-read-error"]')!.textContent).toBe("Background activity is unavailable right now.");
    expect(q('[data-testid="background-summary"]')!.textContent).toContain("Cancelled before it ran");
    await act(async () => [...h!.container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("an older page says it is loading, or says it failed and can be asked again", async () => {
    installMockApi();
    const older = vi.fn();
    h = mount(disclosure([cancelledCheck("c1")], { hasMore: true, loadingMore: true }));
    await openDetails(q('[data-testid="background-disclosure"] > details')!);
    expect(h.text()).toContain("Loading earlier background activity…");
    h.rerender(disclosure([cancelledCheck("c1")], { hasMore: true, moreError: "Couldn't reach the box to read background activity.", onLoadOlder: older }));
    expect(q('[data-testid="background-more-error"]')!.textContent).toBe("Couldn't reach the box to read background activity.");
    await act(async () => [...h!.container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
    expect(older).toHaveBeenCalledTimes(1);
  });

  it("reads the next older page when the end of the list scrolls into view, and not before", async () => {
    installMockApi();
    let visible: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (e: Array<{ isIntersecting: boolean }>) => void) {
          visible = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    const older = vi.fn();
    h = mount(disclosure([cancelledCheck("c1")], { hasMore: true, onLoadOlder: older }));
    expect(visible).toBeNull(); // closed: no list, no observer
    await openDetails(q('[data-testid="background-disclosure"] > details')!);
    expect(older).not.toHaveBeenCalled();
    act(() => visible!([{ isIntersecting: false }]));
    expect(older).not.toHaveBeenCalled();
    act(() => visible!([{ isIntersecting: true }]));
    expect(older).toHaveBeenCalledTimes(1);
  });
});

describe("the source row of a confirmed input", () => {
  const input = (items: Receipt[], id = "m_check") => inputsByMessageId(items).get(id)!;

  it("names the source, outcome and time, keeps the message's own text one click away, and is closed", () => {
    installMockApi();
    h = mount(<BackgroundInputRow input={input([postedCheck("r1", "m_check", { at: T0 })])} text={"Check the build\nand report"} />);
    const row = q('[data-testid="background-input"]') as HTMLDetailsElement;
    expect(row.open).toBe(false);
    expect(row.tagName).toBe("DETAILS");
    expect(row.getAttribute("data-message-id")).toBe("m_check");
    expect(row.querySelector("summary")!.textContent).toContain("Scheduled check· Delivered to the chat");
    expect(row.querySelector("time")!.getAttribute("datetime")).toBe(new Date(T0).toISOString());
    expect(row.querySelector<HTMLElement>('[data-testid="background-original"]')!.textContent).toBe("Check the build\nand report");
    expect(row.querySelector("summary h1, summary h2, summary h3, summary h4")).toBeNull();
  });

  it("says how many identical repeats were merged into it", () => {
    installMockApi();
    const lead = postedCheck("r1", "m_check");
    h = mount(<BackgroundInputRow input={input([lead, foldedCheck("r2", lead), foldedCheck("r3", lead)])} text="x" />);
    expect(q('[data-testid="background-input-folded"]')!.textContent).toBe("· 2 identical repeats merged");
    h.unmount();
    h = mount(<BackgroundInputRow input={input([lead, foldedCheck("r2", lead)])} text="x" />);
    expect(q('[data-testid="background-input-folded"]')!.textContent).toBe("· 1 identical repeat merged");
  });

  it("is plain text: markup in the message is shown, never run or linked", () => {
    installMockApi();
    h = mount(<BackgroundInputRow input={input([postedCheck("r1", "m_check")])} text={'<img src=x onerror=alert(1)> https://evil.example'} />);
    const original = q('[data-testid="background-original"]')!;
    expect(original.querySelector("img, a")).toBeNull();
    expect(original.textContent).toContain("<img src=x");
  });
});

describe("Fleet: failures that reach no chat", () => {
  const names: Record<string, string> = { envie: "Envie" };
  const projectName = (p: string) => names[p] ?? null;

  it("draws nothing on a box without the channel, or with no failures", async () => {
    installMockApi();
    h = mount(<FleetBackground projectName={projectName} />);
    await h.flush();
    expect(q('[data-testid="fleet-background"]')).toBeNull();
    h.unmount();
    installMockApi({ backgroundList: () => Promise.resolve(page([])) });
    resetBackgroundStore();
    h = mount(<FleetBackground projectName={projectName} />);
    await h.flush();
    expect(q('[data-testid="fleet-background"]')).toBeNull();
  });

  it("asks for the orphan scope (a null session) and draws its failures in the same disclosure, grouped by project", async () => {
    const list = vi.fn(() => Promise.resolve(page([failedDelivery("f1", { project: "envie", reason: "target-gone" }), failedDelivery("f2", { project: null, origin: "peer" }), failedDelivery("f3", { project: "unknown-slug" })])));
    installMockApi({ backgroundList: list });
    h = mount(<FleetBackground projectName={projectName} />);
    await h.flush();
    expect(list).toHaveBeenCalledWith({ sessionId: null });
    expect(q('[data-testid="background-failed-count"]')!.textContent).toBe("· 3 not delivered");
    await openDetails(q('[data-testid="background-disclosure"] > details')!);
    const labels = qa('[data-testid="background-history"] > div > p').map((p) => p.textContent);
    expect(labels).toEqual(["Envie", "Not in a project", "unknown-slug"]);
    expect(qa('[data-testid="background-receipt"]').map((e) => e.getAttribute("data-origin"))).toEqual(["webhook", "peer", "webhook"]);
  });

  it("a read that failed says so with Try again, rather than leaving a failure unseen", async () => {
    let fail = true;
    installMockApi({ backgroundList: () => (fail ? Promise.reject(new Error("down")) : Promise.resolve(page([failedDelivery("f1")]))) });
    h = mount(<FleetBackground projectName={projectName} />);
    await h.flush();
    expect(q('[data-testid="background-read-error"]')!.textContent).toMatch(/Couldn't reach the box/);
    fail = false;
    await act(async () => [...h!.container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
    await h.flush();
    expect(q('[data-testid="background-read-error"]')).toBeNull();
    expect(q('[data-testid="background-failed-count"]')!.textContent).toBe("· 1 not delivered");
  });
});
