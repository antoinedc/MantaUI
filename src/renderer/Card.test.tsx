// @vitest-environment jsdom
//
// Component tests for the Card chrome primitive (BET-531, stage 2 of M527).
//
// The primitive's "tokens" are class names that map through tailwind.config.js
// to the design tokens (rounded-lg → --r-lg 12px, border-border → --border,
// bg-bg-soft → --card via the card-rgb channel, px-4/py-3 → sp-4/sp-3). jsdom
// loads no stylesheet, so the contract is asserted on the exact class strings
// — a retune of Card's chrome fails here immediately.
//
// The GroupCard consolidation (Settings.tsx) is not imported here — Settings
// pulls in shell/Qr deps that aren't jsdom-loadable — so its no-visual-change
// proof is the visual gate (`npm run visual`, settings baselines), per BET-531.
// The AskCardShell migration smoke is exercised through the real exported
// PermissionCard / QuestionCard call sites below.

import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { mount, type Harness } from "./testHarness";
import { Card } from "./Card";
import { PermissionCard, QuestionCard } from "./Cards";
import type { PermissionRequest, QuestionRequest } from "../shared/types";

const CHROME = "rounded-lg border border-border bg-bg-soft px-4 py-3";
const DANGER_CHROME = "rounded-lg border border-danger bg-danger-bg px-4 py-3";

function chromeEl(h: Harness): HTMLElement {
  const el = h.container.querySelector("div.rounded-lg") as HTMLElement;
  expect(el).toBeTruthy();
  return el;
}

describe("Card", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("renders the chrome surface/edge/radius/padding per the contract", () => {
    h = mount(<Card>content</Card>);
    const el = h.container.firstElementChild as HTMLElement;
    expect(el.className).toBe(CHROME);
  });

  it("danger variant renders the danger surface + danger edge", () => {
    h = mount(<Card danger>content</Card>);
    const el = h.container.firstElementChild as HTMLElement;
    expect(el.className).toBe(DANGER_CHROME);
  });

  it("renders header/body/actions slots with the intra-card rhythm", () => {
    h = mount(
      <Card header={<span>H</span>} actions={<button>Go</button>}>
        body
      </Card>,
    );
    const chrome = h.container.firstElementChild as HTMLElement;
    const [header, body, actions] = Array.from(chrome.children);
    // header→body sp-3 (mt-3); body→actions sp-4 (mt-4).
    expect(header.className).toBe("flex items-start gap-3");
    expect(body.className).toBe("mt-3");
    expect(actions.className).toBe("flex items-center gap-2 mt-4");
    expect(body.textContent).toBe("body");
    expect(actions.textContent).toBe("Go");
  });

  it("elevated adds the --shadow-md lift; default stays flat", () => {
    h = mount(<Card>flat</Card>);
    expect((h.container.firstElementChild as HTMLElement).className).toBe(CHROME);
    h.unmount();
    h = mount(<Card elevated>lifted</Card>);
    expect((h.container.firstElementChild as HTMLElement).className).toBe(
      `${CHROME} shadow-md`,
    );
  });

  it("renders children flush to the top when there is no header", () => {
    h = mount(<Card>alone</Card>);
    const chrome = h.container.firstElementChild as HTMLElement;
    expect(chrome.children.length).toBe(0);
    expect(chrome.textContent).toBe("alone");
  });

  it("has no className escape hatch — the prop is not accepted (compile-time)", () => {
    // If Card ever grew a className prop this directive becomes unused and
    // typecheck fails — the standing-decision-3 guard lives in the types.
    // @ts-expect-error — Card must NOT accept className (M527 decision 3)
    void <Card className="bg-red-500">x</Card>;
    expect(true).toBe(true);
  });
});

describe("Card migration — ask-card call sites (BET-531 two-adopter rule)", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const perm: PermissionRequest = {
    id: "p1",
    sessionID: "s1",
    permission: "bash",
    metadata: { command: "ls -la" },
    always: [],
  };

  const question: QuestionRequest = {
    id: "q1",
    sessionID: "s1",
    requestId: "que_1",
    questions: [
      {
        question: "Which column ordering?",
        header: "CSV export",
        options: [
          { label: "A", description: "option a" },
          { label: "B (Recommended)", description: "option b" },
        ],
      },
    ],
  };

  it("PermissionCard renders through Card's non-danger chrome + elevated lift (no className injection)", () => {
    h = mount(<PermissionCard perm={perm} onReply={() => {}} />);
    // Ask cards float over the transcript, so they carry the elevated lift.
    expect(chromeEl(h).className).toBe(`${CHROME} shadow-md`);
    expect(h.text()).toContain("Allow once");
    expect(h.text()).toContain("Reject");
    expect(h.text()).toContain("ls -la");
  });

  it("QuestionCard renders through Card's elevated chrome with the action footer", () => {
    h = mount(<QuestionCard request={question} onReply={() => {}} onReject={() => {}} />);
    expect(chromeEl(h).className).toBe(`${CHROME} shadow-md`);
    expect(h.text()).toContain("Submit");
    expect(h.text()).toContain("Dismiss");
  });

  it("clicking a QuestionCard option toggles selection without throwing; Submit renders", () => {
    h = mount(<QuestionCard request={question} onReply={() => {}} onReject={() => {}} />);
    // Full-width `.opt` option rows are labels wrapping an sr-only control.
    const inputs = Array.from(
      h.container.querySelectorAll("input[type='radio'], input[type='checkbox']"),
    ) as HTMLInputElement[];
    expect(inputs.length).toBe(2);
    // Single-select preselects the recommended option (B). Click option A.
    act(() => inputs[0].click());
    expect(inputs[0].checked).toBe(true);
    // No throw, and the primary Submit action still renders.
    expect(h.text()).toContain("Submit");
  });

  it("QuestionCard shows a page's note between the options and Submit, and says Submit again after a failed send (the choice stays)", () => {
    h = mount(<QuestionCard request={question} onReply={() => {}} onReject={() => {}} note={<p data-testid="qnote">If no one answers, Dev goes with the recommended option.</p>} />);
    const note = h.container.querySelector('[data-testid="qnote"]')!;
    const submit = Array.from(h.container.querySelectorAll("button")).find((b) => b.textContent?.startsWith("Submit"))!;
    expect(note.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(submit.textContent).toContain("Submit");
    expect(submit.textContent).not.toContain("again");
    h.rerender(<QuestionCard request={question} onReply={() => {}} onReject={() => {}} failed />);
    const again = Array.from(h.container.querySelectorAll("button")).find((b) => b.textContent?.startsWith("Submit"))!;
    expect(again.textContent).toContain("Submit again");
    const inputs = Array.from(h.container.querySelectorAll("input[type='radio']")) as HTMLInputElement[];
    expect(inputs[1].checked).toBe(true); // the recommended option is still the chosen one
  });

  describe("a typed answer to a single choice is sent alone", () => {
    const single = { question: "Which?", header: "Pick", multiple: false, options: [{ label: "A (Recommended)", description: "" }, { label: "B", description: "" }] };
    const sent: string[][][] = [];
    const show = (...questions: QuestionRequest["questions"]) => {
      sent.length = 0;
      h = mount(<QuestionCard request={{ ...question, questions }} onReply={(a) => sent.push(a)} onReject={() => {}} />);
    };
    const boxes = () => [...h!.container.querySelectorAll<HTMLInputElement>('input[type="text"]')];
    const options = () => [...h!.container.querySelectorAll<HTMLInputElement>('input[type="radio"], input[type="checkbox"]')];
    const type = (text: string, box = 0) =>
      act(() => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(boxes()[box], text);
        boxes()[box].dispatchEvent(new Event("input", { bubbles: true }));
      });
    const pick = (i: number) => act(() => options()[i].click());
    const submit = () => act(() => [...h!.container.querySelectorAll("button")].find((b) => /^Submit/.test(b.textContent!))!.click());

    it("drops the preselected recommended option, and shows it unchosen", () => {
      show(single);
      type("mine");
      expect(options().map((o) => o.checked)).toEqual([false, false]);
      submit();
      expect(sent).toEqual([[["mine"]]]);
    });

    it("drops an option chosen before typing", () => {
      show(single);
      pick(1);
      type("mine");
      submit();
      expect(sent).toEqual([[["mine"]]]);
    });

    it("sends only an option picked after typing, and dims the text that stays behind", () => {
      show(single);
      type("mine");
      expect(boxes()[0].className).toContain("text-text ");
      pick(1);
      expect(boxes()[0].value).toBe("mine");
      expect(boxes()[0].className).not.toContain("text-text ");
      submit();
      expect(sent).toEqual([[["B"]]]);
    });

    it("keeps the chosen option when only spaces are typed", () => {
      show(single);
      type("   ");
      submit();
      expect(sent).toEqual([[["A (Recommended)"]]]);
    });

    it("applies to each question of a card on its own", () => {
      show(single, single);
      type("mine", 1);
      submit();
      expect(sent).toEqual([[["A (Recommended)"], ["mine"]]]);
    });

    it("still sends both the ticked options and the text for a multiple choice", () => {
      show({ ...single, multiple: true });
      pick(1);
      type("mine");
      expect(boxes()[0].className).toContain("text-text ");
      submit();
      expect(sent).toEqual([[["B", "mine"]]]);
    });
  });

  it("QuestionCard survives a malformed payload (missing options) without throwing", () => {
    const bad = {
      id: "qbad",
      sessionID: "s1",
      requestId: "que_bad",
      // A question with NO options array — the defensive guard must not throw.
      questions: [{ question: "Broken?", header: "Broken" }],
    } as unknown as QuestionRequest;
    h = mount(<QuestionCard request={bad} onReply={() => {}} onReject={() => {}} />);
    // Still renders the shell + actions rather than blanking.
    expect(h.text()).toContain("Broken");
    expect(h.text()).toContain("Submit");
  });

  // answerInline (Needs you's tracker questions): the same card, with the additions off unless asked for
  describe("QuestionCard answerInline", () => {
    const ask = (over: Partial<QuestionRequest["questions"][0]> = {}): QuestionRequest => ({
      id: "q",
      sessionID: "",
      questions: [{ question: "", header: "Only the reports page, or every table?", options: [{ label: "Reports (Recommended)", description: "" }, { label: "Every table", description: "" }], multiple: false, custom: true, ...over }],
    });
    const primary = () => h!.container.querySelector<HTMLButtonElement>("button[type='submit']")!;

    it("off by default: Submit is disabled until something is chosen or typed, whatever `custom` says, and the card is not a form", () => {
      h = mount(<QuestionCard request={ask({ custom: false, options: [{ label: "A", description: "" }] })} onReply={() => {}} onReject={() => {}} />);
      expect(h.container.querySelector("form")).toBeNull();
      expect(h.container.querySelector("input[type='text']")).not.toBeNull(); // task questions always have the box
      h.unmount();
      h = mount(<QuestionCard request={ask({ options: [{ label: "A", description: "" }, { label: "B", description: "" }] })} onReply={() => {}} onReject={() => {}} />);
      const submit = Array.from(h.container.querySelectorAll("button")).find((b) => b.textContent?.startsWith("Submit"))!;
      expect(submit.disabled).toBe(true);
    });

    it("the title is the question; the primary reads Go with “B” only while it is the only thing chosen; busy words the buttons", () => {
      h = mount(<QuestionCard request={ask()} answerInline onReply={() => {}} onReject={() => {}} />);
      expect(h.text()).toContain("Only the reports page, or every table?");
      expect(primary().textContent).toContain("Go with “Reports”");
      act(() => (h!.container.querySelectorAll("input[type='radio']")[1] as HTMLInputElement).click());
      expect(primary().textContent).toContain("Submit");
      expect(primary().textContent).not.toContain("Go with");
      h.rerender(<QuestionCard request={ask()} answerInline busy="submit" onReply={() => {}} onReject={() => {}} />);
      expect(primary().textContent).toContain("Sending…");
      expect(primary().disabled).toBe(true);
    });

    it("typing clears the chosen option and is sent alone here too", () => {
      const sent: string[][][] = [];
      h = mount(<QuestionCard request={ask()} answerInline onReply={(a) => sent.push(a)} onReject={() => {}} />);
      const input = h.container.querySelector<HTMLInputElement>('input[type="text"]')!;
      act(() => {
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "mine");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect([...h.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map((r) => r.checked)).toEqual([false, false]);
      act(() => primary().click());
      expect(sent).toEqual([[["mine"]]]);
    });

    it("custom: false hides the typed answer; the options carry a radiogroup named by the title", () => {
      h = mount(<QuestionCard request={ask({ custom: false })} answerInline onReply={() => {}} onReject={() => {}} />);
      expect(h.container.querySelector("input[type='text'], textarea")).toBeNull();
      const group = h.container.querySelector("[role='radiogroup']")!;
      expect(document.getElementById(group.getAttribute("aria-labelledby")!)!.textContent).toContain("Only the reports page");
    });
  });
});
