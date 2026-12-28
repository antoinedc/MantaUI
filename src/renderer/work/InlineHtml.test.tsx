// @vitest-environment jsdom
//
// The inline HTML component (HTML artifacts step 2; mockups transcript.html, report-funnel.html): a card with a header (title, meta, ⤢) over the locked frame; auto-height from the frame's own message, capped
// (about 300 px in a chat, 330 in a report) with Show all / Show less in place; ⤢ opens it over the whole main section; a card that never hears from its frame says it didn't load. The lock itself is PageFrame's.

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "../testHarness";
import { resetExpandedPanels } from "./expandPanel";
import { installDialogShim } from "./dialogShim";
import { CAP, CARD_MAX_WIDTH, CARD_MIN_WIDTH, FRAME_MS, InlineHtml, STORM_COMMITS, STORM_GAP_MS, STORM_MS, bodyHeight, type InlineVariant } from "./InlineHtml";
import { InlineHtmlPanel } from "./InlineHtmlPanel";
import { closeInlineHtml, resetInlineHtml, useOpenInline } from "./inlineHtmlStore";

beforeAll(() => installDialogShim());

const SRC = `https://box.example/widgets/${"ab".repeat(32)}`;

describe("bodyHeight", () => {
  it("is the content's height, held to the cap until Show all", () => {
    expect(bodyHeight(120, "chat", false)).toBe(120);
    expect(bodyHeight(900, "chat", false)).toBe(CAP.chat);
    expect(bodyHeight(900, "report", false)).toBe(CAP.report);
    expect(bodyHeight(900, "chat", true)).toBe(900);
  });
});

describe("InlineHtml", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    resetStore();
    resetInlineHtml();
    resetExpandedPanels();
    installMockApi();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const card = (over: Partial<Parameters<typeof InlineHtml>[0]> = {}) => (
    <InlineHtml src={SRC} title="Invoices per week" variant="chat" without="message" start={{ width: 520, height: 240, aspectRatio: null }} {...over} />
  );
  const mountCard = async (over: Partial<Parameters<typeof InlineHtml>[0]> = {}) => {
    h = mount(card(over));
    await h.flush();
  };
  const frame = () => document.querySelector<HTMLIFrameElement>("iframe")!;
  const body = () => document.querySelector<HTMLElement>('[data-testid="wm-inline-body"]')!;
  // the card applies a height a frame later (FRAME_MS): wait that out
  const say = async (data: unknown, source: unknown = frame().contentWindow) => {
    await act(async () => void window.dispatchEvent(new MessageEvent("message", { data, source: source as MessageEventSource })));
    await act(async () => void (await new Promise((r) => setTimeout(r, FRAME_MS + 25))));
    await h!.flush();
  };
  const button = (re: RegExp) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => re.test(`${b.textContent} ${b.getAttribute("aria-label") ?? ""}`));
  const press = async (b: Element | undefined) => {
    await act(async () => void (b as HTMLElement).click());
    await h!.flush();
  };

  describe("a card that comes back (#241)", () => {
    // jsdom lays nothing out: the frame's box is what the card was drawn at before it heard from the page
    const boxHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!;
    beforeEach(() => Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, get(this: Element) { return this.classList.contains("wm-inl-in") ? 240 : 0; } }));
    afterEach(() => Object.defineProperty(Element.prototype, "clientHeight", boxHeight));

    it("names its frame with the size it first started at, and a first showing is not named", async () => {
      await mountCard();
      expect(frame().hasAttribute("name")).toBe(false);
      await say({ height: 550 });
      expect(frame().hasAttribute("name")).toBe(false);
      h!.unmount();
      await mountCard();
      expect(frame().getAttribute("name")).toBe("manta-start:240");
    });

    it("leaves the full view's frame unnamed", async () => {
      await mountCard();
      await say({ height: 550 });
      h!.unmount();
      h = mount(<>{card()}<InlineHtmlPanel /></>);
      await h.flush();
      await press(button(/open over the page/i));
      const [inCard, full] = [...document.querySelectorAll("iframe")];
      expect(inCard.getAttribute("name")).toBe("manta-start:240");
      expect(full.hasAttribute("name")).toBe(false);
    });
  });

  it("draws the title and meta in a header over a locked frame, and no 'sandboxed' or 'no network' words anywhere", async () => {
    await mountCard({ meta: "numbers as of 09:02" });
    expect(document.body.textContent).toContain("Invoices per week");
    expect(document.body.textContent).toContain("numbers as of 09:02");
    expect(document.body.textContent).not.toMatch(/sandbox|no network/i);
    expect(frame().getAttribute("src")).toBe(SRC);
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame().hasAttribute("srcdoc")).toBe(false);
  });

  // jsdom has no layout: "never wider than the column" is the CSS (a block card with a max-width), shown in the real app by scripts/visual/wm-inline-electron.cjs
  const section = () => document.querySelector<HTMLElement>("section.wm-inl")!;
  it.each([
    ["no width: the stylesheet's 520 px", null, ""],
    ["400", 400, "400px"],
    ["1000", 1000, "1000px"],
    ["an absurdly large one is held to the ceiling", 1e9, `${CARD_MAX_WIDTH}px`],
    ["an absurdly small one is held to the floor", 1, `${CARD_MIN_WIDTH}px`],
    ["zero is no width", 0, ""],
  ])("chat card, declared width %s", async (_name, width, maxWidth) => {
    await mountCard({ start: { width, height: 240, aspectRatio: null } });
    expect(section().style.maxWidth).toBe(maxWidth);
    // a preferred width, never a fixed one: a narrower column narrows the card
    expect(section().style.width).toBe("");
    expect(section().style.minWidth).toBe("");
  });

  it("the starting box before the first height is as wide as the card, not held to 520 px", async () => {
    await mountCard({ start: { width: 1000, height: 240, aspectRatio: null } });
    expect(body().style.maxWidth).toBe("none");
  });

  it("a report card ignores a width: it is as wide as its report", async () => {
    await mountCard({ variant: "report", start: { width: 1000, height: 240, aspectRatio: null } });
    expect(section().style.maxWidth).toBe("");
    expect(body().style.maxWidth).toBe("var(--inline-max-w)");
  });

  it("keeps the agent's starting size until the frame says its height, then is the content's height", async () => {
    await mountCard();
    expect(body().style.aspectRatio).not.toBe("");
    expect(body().style.height).toBe("");
    await say({ height: 180 });
    expect(body().style.height).toBe("180px");
    expect(body().style.aspectRatio).toBe("");
    await say({ height: 210 });
    expect(body().style.height).toBe("210px");
  });

  it("a frame that sends heights as fast as it can costs a handful of resizes, not one per message, and settles on the last one; one-pixel wobble is no change", async () => {
    await mountCard();
    let applied = 0;
    const seen = new MutationObserver(() => (applied += 1));
    seen.observe(body(), { attributes: true, attributeFilter: ["style"] });
    // 300 messages, 2 ms apart (a page that never stops changing): far more than the card can usefully draw
    const started = performance.now();
    for (let i = 0; i < 300; i++) {
      await act(async () => void window.dispatchEvent(new MessageEvent("message", { data: { height: 60 + ((i * 37) % 230) }, source: frame().contentWindow as MessageEventSource })));
      await act(async () => void (await new Promise((r) => setTimeout(r, 2))));
    }
    await act(async () => void (await new Promise((r) => setTimeout(r, 400))));
    await h!.flush();
    seen.disconnect();
    // what the card allows in one STORM_MS, for as long as the messages really took: a slow machine stretches them
    const windows = Math.ceil((performance.now() - started) / STORM_MS);
    expect(applied).toBeLessThanOrEqual(windows * (STORM_COMMITS + STORM_MS / STORM_GAP_MS));
    expect(body().style.height).toBe(`${60 + ((299 * 37) % 230)}px`);
  }, 20000);

  it("a wobble of one pixel around a settled height is no change at all", async () => {
    await mountCard();
    await say({ height: 250 });
    expect(body().style.height).toBe("250px");
    let applied = 0;
    const seen = new MutationObserver(() => (applied += 1));
    seen.observe(body(), { attributes: true, attributeFilter: ["style"] });
    for (const h of [251, 249, 250, 251, 249]) await say({ height: h });
    seen.disconnect();
    expect(applied).toBe(0);
    expect(body().style.height).toBe("250px");
    await say({ height: 252 });
    expect(body().style.height).toBe("252px");
  });

  it("ignores a height from any window but its frame's", async () => {
    await mountCard();
    await say({ height: 180 }, window);
    await say({ height: 180 }, null);
    expect(body().style.height).toBe("");
  });

  it.each<[InlineVariant, number]>([["chat", CAP.chat], ["report", CAP.report]])("caps a tall %s card at %i px with a Show all, whatever the page claims, and no Show all while it fits", async (variant, cap) => {
    await mountCard({ variant });
    await say({ height: cap - 10 });
    expect(button(/show all/i)).toBeUndefined();
    expect(body().style.height).toBe(`${cap - 10}px`);
    await say({ height: 1e9 });
    expect(body().style.height).toBe(`${cap}px`);
    expect(button(/show all/i)).toBeDefined();
    expect(document.querySelector("[data-folded]")).not.toBeNull();
  });

  it("Show all expands in place (the card takes the content's height, bounded), Show less folds it back", async () => {
    await mountCard();
    await say({ height: 900 });
    expect(body().style.height).toBe("300px");
    await press(button(/show all/i));
    expect(body().style.height).toBe("900px");
    expect(button(/show all/i)).toBeUndefined();
    await press(button(/show less/i));
    expect(body().style.height).toBe("300px");
    expect(button(/show less/i)).toBeUndefined();
    await press(button(/show all/i));
    await say({ height: 1e9 });
    expect(body().style.height).toBe("6000px");
  });

  it("a card that is drawn again (scrolled out of the transcript and back) comes back as it was: its fold and its last height", async () => {
    await mountCard();
    await say({ height: 900 });
    await press(button(/show all/i));
    h!.unmount();
    h = mount(card());
    await h.flush();
    expect(body().style.height).toBe("900px");
    expect(button(/show less/i)).toBeDefined();
  });

  it("⤢ opens the content over the main section (the store the viewer reads), never changing the card", async () => {
    let seen: ReturnType<typeof useOpenInline> = null;
    const Probe = () => {
      seen = useOpenInline();
      return null;
    };
    h = mount(
      <>
        {card({ meta: "numbers as of 09:02" })}
        <Probe />
      </>,
    );
    await h.flush();
    await say({ height: 250 });
    await press(button(/open over the page/i));
    expect(seen).toEqual({ src: SRC, title: "Invoices per week", meta: "numbers as of 09:02" });
    expect(body().style.height).toBe("250px");
    act(() => closeInlineHtml());
  });

  const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

  it("a frame that loaded and never said a height didn't load: it says so, and what the card sits in is complete without it", async () => {
    await mountCard({ without: "report", variant: "report", silentMs: 40 });
    await act(async () => void frame().dispatchEvent(new Event("load")));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    await wait(80);
    expect(document.querySelector('[role="alert"]')!.textContent).toBe("This didn’t load. The report is complete without it.");
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("a card drawn again with a remembered height still needs a fresh word from its frame: a page that has since gone is said not to have loaded", async () => {
    await mountCard({ silentMs: 40 });
    await say({ height: 260 });
    h!.unmount();
    h = mount(card({ silentMs: 40 }));
    await h.flush();
    expect(body().style.height).toBe("260px"); // the remembered height keeps the layout still
    await act(async () => void frame().dispatchEvent(new Event("load")));
    await wait(120);
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    // and one that answers again is fine
    h!.unmount();
    h = mount(card({ silentMs: 40 }));
    await h.flush();
    await act(async () => void frame().dispatchEvent(new Event("load")));
    await say({ height: 260 });
    await wait(120);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("a frame that does say its height is never called failed", async () => {
    await mountCard({ silentMs: 40 });
    await act(async () => void frame().dispatchEvent(new Event("load")));
    await say({ height: 200 });
    await wait(120);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(frame()).not.toBeNull();
  });
});

describe("the over-the-page view (⤢)", () => {
  let h: Harness | null = null;
  beforeEach(() => {
    resetStore();
    resetInlineHtml();
    resetExpandedPanels();
    installMockApi();
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const dialog = () => document.querySelector<HTMLDialogElement>('dialog[data-testid="wm-inline-view"]')!;

  it("opens over the whole main section with only × (no Expand / Collapse, never the side panel), holding the same locked frame; × closes it", async () => {
    h = mount(<InlineHtmlPanel />);
    await h.flush();
    expect(dialog().open).toBe(false);
    const { openInlineHtml } = await import("./inlineHtmlStore");
    await act(async () => void openInlineHtml({ src: SRC, title: "Invoices per week", meta: "numbers as of 09:02" }));
    await h.flush();
    expect(dialog().open).toBe(true);
    expect(dialog().hasAttribute("data-expanded")).toBe(true);
    expect(dialog().querySelector('button[aria-label="Expand"]')).toBeNull();
    expect(dialog().querySelector('button[aria-label="Collapse"]')).toBeNull();
    const buttons = [...dialog().querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
    expect(buttons).toEqual(["Close"]);
    const f = dialog().querySelector("iframe")!;
    expect(f.getAttribute("src")).toBe(SRC);
    expect(f.getAttribute("sandbox")).toBe("allow-scripts");
    expect(dialog().textContent).toContain("Invoices per week");
    expect(dialog().textContent).toContain("numbers as of 09:02");
    await act(async () => void dialog().querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    await h.flush();
    expect(dialog().open).toBe(false);
  });

  it("stays expanded whatever the session remembers for its kind of panel (it has no Collapse to remember)", async () => {
    const { useExpandedKind } = await import("./expandPanel");
    let set: (on: boolean) => void = () => {};
    const Probe = () => {
      [, set] = useExpandedKind("wm-inline-view", true);
      return null;
    };
    // the session remembered "collapsed" for this kind of panel before the viewer is first drawn
    h = mount(<Probe />);
    await h.flush();
    act(() => set(false));
    h.unmount();
    h = mount(<InlineHtmlPanel />);
    await h.flush();
    const { openInlineHtml } = await import("./inlineHtmlStore");
    await act(async () => void openInlineHtml({ src: SRC, title: "x" }));
    await h.flush();
    expect(dialog().hasAttribute("data-expanded")).toBe(true);
  });
});
