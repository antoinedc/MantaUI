// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { mount, type Harness } from "./testHarness";
import { TranscriptTail, type TranscriptContext } from "./Transcript";

const ctx = (over: Partial<TranscriptContext> = {}): TranscriptContext => ({
  running: false,
  liveTurn: null,
  showLoadEarlier: false,
  loadingEarlier: false,
  onLoadEarlier: () => {},
  activeTodos: null,
  questions: [],
  onReplyQuestion: () => {},
  onRejectQuestion: () => {},
  ...over,
});

describe("TranscriptTail", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("is a flex column that owns the gap between its children", () => {
    h = mount(<TranscriptTail context={ctx()} />);
    const root = h.container.firstElementChild as HTMLElement;
    expect(root.style.display).toBe("flex");
    expect(root.style.flexDirection).toBe("column");
    expect(root.style.gap).toBe("var(--block-gap)");
  });

  it("separates the tail from the last message row without depending on the working row", () => {
    // The working row unmounts when the turn ends; the gap above the tail must
    // not unmount with it (that was the "Reflected for … touches the TODO card"
    // bug). It lives on the container, so it is there in BOTH states.
    for (const running of [true, false]) {
      h?.unmount();
      h = mount(<TranscriptTail context={ctx({ running })} />);
      const root = h.container.firstElementChild as HTMLElement;
      expect(root.style.paddingTop).toBe("var(--block-gap)");
    }
  });

  it("renders the handoff cards right after the todo checklist and before the plan card", () => {
    h = mount(
      <TranscriptTail
        context={ctx({
          activeTodos: [{ content: "do it", status: "pending" }],
          handoffCards: <div data-testid="hc" />,
          planCard: <div data-testid="pc" />,
        })}
      />,
    );
    const todo = [...h.container.querySelectorAll("span")].find((e) => e.textContent === "Todo")!;
    const hc = h.container.querySelector('[data-testid="hc"]')!;
    const pc = h.container.querySelector('[data-testid="pc"]')!;
    expect(todo.compareDocumentPosition(hc) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hc.compareDocumentPosition(pc) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("takes the todo checklist's place when there are no todos", () => {
    h = mount(<TranscriptTail context={ctx({ handoffCards: <div data-testid="hc" /> })} />);
    expect(h.container.querySelector('[data-testid="hc"]')).not.toBeNull();
  });

  describe("question cards", () => {
    const request = { id: "que_1", sessionID: "ses_1", questions: [{ question: "Which branch?", header: "Branch", options: [{ label: "main (Recommended)", description: "" }], multiple: false }] };
    const button = (text: string) => [...h!.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim().startsWith(text)) as HTMLButtonElement | undefined;

    it("A1 a press reads Sending… and disables both buttons in the press's own render, before the handler settles; no second call; pressable again after", async () => {
      const calls: unknown[] = [];
      let settle!: () => void;
      const onReplyQuestion = (q: unknown, a: unknown) => {
        calls.push([q, a]);
        return new Promise<void>((r) => (settle = r));
      };
      h = mount(<TranscriptTail context={ctx({ questions: [request] as never, onReplyQuestion })} />);
      await act(async () => button("Submit")!.click());
      expect(calls).toHaveLength(1);
      expect(button("Sending…")!.disabled).toBe(true);
      expect(button("Dismiss")!.disabled).toBe(true);
      await act(async () => button("Sending…")!.click());
      expect(calls).toHaveLength(1);
      await act(async () => settle());
      expect(button("Sending…")).toBeUndefined();
      expect(button("Submit")!.disabled).toBe(false);
    });

    it("Dismiss reads Dismissing… while its handler is out", async () => {
      let settle!: () => void;
      h = mount(<TranscriptTail context={ctx({ questions: [request] as never, onRejectQuestion: () => new Promise<void>((r) => (settle = r)) })} />);
      await act(async () => button("Dismiss")!.click());
      expect(button("Dismissing…")!.disabled).toBe(true);
      expect(button("Submit")!.disabled).toBe(true);
      await act(async () => settle());
      expect(button("Dismiss")!.disabled).toBe(false);
    });
  });
});
