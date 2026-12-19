// @vitest-environment jsdom
//
// `#n` in the words of the new screens (UI build plan row 5): a button that opens that task's panel, only where the box can resolve it (a project is known); "&#39;" and "abc#1" are text.

import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { mount, type Harness } from "../testHarness";
import { TaskRefs, splitRefs } from "./TaskRefs";
import { closeWorkItem, useWorkItemRef } from "./taskPanelStore";

function Shown() {
  const r = useWorkItemRef();
  return <span data-testid="shown">{r ? `${r.project}:${r.item}` : "none"}</span>;
}

describe("splitRefs", () => {
  it("splits a task number out of the words", () => {
    expect(splitRefs("Next up: #53 Prices after a bullet.")).toEqual([{ text: "Next up: " }, { ref: 53 }, { text: " Prices after a bullet." }]);
    expect(splitRefs("Shipped #205 split words, #148 label")).toEqual([{ text: "Shipped " }, { ref: 205 }, { text: " split words, " }, { ref: 148 }, { text: " label" }]);
    expect(splitRefs("#7")).toEqual([{ ref: 7 }]);
  });
  it("leaves what is not a task number alone", () => {
    expect(splitRefs("it&#39;s")).toEqual([{ text: "it&#39;s" }]);
    expect(splitRefs("abc#1 and # 2 and #x")).toEqual([{ text: "abc#1 and # 2 and #x" }]);
    expect(splitRefs("")).toEqual([]);
  });
});

describe("TaskRefs", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
    closeWorkItem();
  });

  it("a #n is a button that opens that project's task; the words around it stay words", () => {
    h = mount(
      <>
        <p data-testid="p">
          <TaskRefs text="Next up: #53 Prices." project="envie" />
        </p>
        <Shown />
      </>,
    );
    expect(h.container.querySelector('[data-testid="p"]')!.textContent).toBe("Next up: #53 Prices.");
    const btn = h.container.querySelector<HTMLElement>("button.wm-ref")!;
    expect(btn.textContent).toBe("#53");
    act(() => btn.click());
    expect(h.container.querySelector('[data-testid="shown"]')!.textContent).toBe("envie:53");
  });

  it("with no project to resolve it in, the text is left as it is: no button", () => {
    h = mount(<TaskRefs text="#53 Prices" project={null} />);
    expect(h.container.querySelector("button")).toBeNull();
    expect(h.container.textContent).toBe("#53 Prices");
  });

  it("a locked place (a card being answered) locks it too", () => {
    h = mount(<TaskRefs text="#53 Prices" project="envie" disabled />);
    expect(h.container.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
  });
});
