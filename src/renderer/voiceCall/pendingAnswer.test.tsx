// @vitest-environment jsdom
// The card of an answer about to go, above the call bar (spec §6), and the window's side of `show_question`. Made-up names only.
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, type Harness } from "../testHarness";

vi.mock("../platform", async (load) => ({ ...(await load<object>()), IS_MAC: true }));
import { refreshVoiceStatus } from "./availability";
import { ANSWER_DONE_MS, endCall, setCallDeps, startCall } from "./call";
import { fakeCall } from "./fakeCall";
import { VoiceBar } from "./VoiceBar";
import { noteScreen, resetWindowCommands, runWindowCommand, setWindowHost, type Place } from "./windowCommands";

let h: Harness | null = null;
afterEach(() => {
  act(() => endCall());
  h?.unmount();
  h = null;
  setCallDeps(null);
  resetWindowCommands();
  document.body.innerHTML = "";
  vi.useRealTimers();
});

const PENDING = { t: "pending", id: "p1", title: "Harbor", text: "Left aligned", ms: 4000 } as const;
const q = (s: string) => h!.container.querySelector<HTMLElement>(s);
const card = () => q('[data-testid="voice-pending"]');
const button = () => [...h!.container.querySelectorAll("button")].find((b) => b.textContent === "Don’t send");
const announced = () => q('[aria-live="polite"]')!.textContent;

async function bar() {
  const f = fakeCall();
  h = mount(<VoiceBar />);
  await act(async () => {
    await startCall();
    f.answer();
  });
  return f;
}

describe("the answer card", () => {
  it("shows the project, the answer and the 4 seconds above the bar's line, announced once by the bar", async () => {
    const f = await bar();
    act(() => f.box(PENDING));
    expect([...card()!.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Harbor", "Left aligned", "Goes in 4 seconds"]);
    expect(card()!.compareDocumentPosition(q(".voice-bar-state")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(announced()).toBe("Harbor. Left aligned. Goes in 4 seconds");
    expect(card()!.querySelector("[aria-live], [role=status], [role=alert]")).toBeNull();
  });

  it("Don't send is a real button: pressed, the box is told; then it says the question is still open", async () => {
    const f = await bar();
    act(() => f.box(PENDING));
    const b = button()!;
    expect([b.tagName, b.getAttribute("type"), b.tabIndex, b.disabled]).toEqual(["BUTTON", "button", 0, false]);
    b.focus();
    expect(document.activeElement).toBe(b);
    // a mouse press, and Enter or Space on a focused button, are the same click
    act(() => b.click());
    expect(f.ofType("dont_send")).toEqual([{ t: "dont_send", id: "p1" }]);
    expect(document.activeElement).toBe(q(".voice-bar"));
    act(() => f.box({ t: "pending_done", id: "p1", outcome: "not_sent" }));
    expect(card()!.textContent).toContain("Not sent. The question is still open.");
    expect(announced()).toBe("Not sent. The question is still open.");
    expect(button()).toBeUndefined();
  });

  it("says what became of it, then leaves; a newer answer takes its place", async () => {
    const f = await bar();
    vi.useFakeTimers();
    for (const [outcome, message, said] of [["sent", undefined, "Answered."], ["needs_tap", undefined, "This one needs a tap."], ["failed", "That one is already answered.", "That one is already answered."]] as const) {
      act(() => f.box(PENDING));
      act(() => f.box({ t: "pending_done", id: "p1", outcome, ...(message ? { message } : {}) }));
      expect(card()!.textContent).toContain(said);
      act(() => vi.advanceTimersByTime(ANSWER_DONE_MS));
      expect(card()).toBeNull();
    }
    act(() => f.box(PENDING));
    act(() => f.box({ t: "pending_done", id: "p1", outcome: "not_sent" }));
    act(() => f.box({ ...PENDING, id: "p2", text: "Split" }));
    act(() => vi.advanceTimersByTime(ANSWER_DONE_MS * 2));
    expect(card()!.textContent).toContain("Split");
    act(() => f.box({ t: "pending_done", id: "p1", outcome: "sent" }));
    expect(card()!.textContent).toContain("Goes in 4 seconds");
  });
});

describe("the card of a message passed to a project's chat", () => {
  const MESSAGE = { ...PENDING, kind: "message", text: "Archive the old invoices in Harbor" } as const;
  const speak = async (language: "en" | "fr") => {
    (window as unknown as { api: object }).api = { voiceStatus: () => Promise.resolve({ available: true, language }) };
    await refreshVoiceStatus();
  };
  afterEach(() => speak("en"));

  it.each([
    ["en", "answer", "Your answer", "Goes in 4 seconds", "Don’t send", "Answered.", "Not sent. The question is still open."],
    ["en", "message", "Your message", "Goes in a few seconds", "Don’t send", "Sent.", "Not sent."],
    ["fr", "answer", "Ta réponse", "Envoi dans 4 secondes", "Ne pas envoyer", "Répondu.", "Pas envoyé. La question reste ouverte."],
    ["fr", "message", "Ton message", "Envoi dans quelques secondes", "Ne pas envoyer", "Envoyé.", "Pas envoyé."],
  ] as const)("%s %s: its label, the one button, then what became of it", async (language, kind, label, waiting, stop, sent, notSent) => {
    await speak(language);
    const f = await bar();
    for (const [outcome, said] of [["sent", sent], ["not_sent", notSent]] as const) {
      act(() => f.box({ ...MESSAGE, kind }));
      expect(card()!.getAttribute("aria-label")).toBe(label);
      expect([...card()!.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Harbor", MESSAGE.text, waiting]);
      expect([...card()!.querySelectorAll("button")].map((b) => b.textContent)).toEqual([stop]);
      act(() => f.box({ t: "pending_done", id: "p1", outcome }));
      expect(card()!.querySelector(".voice-pending-state")!.textContent).toBe(said);
      expect(announced()).toBe(said);
      expect(card()!.querySelector("button")).toBeNull();
    }
  });

  it("Don't send tells the box, and a failure shows the box's sentence", async () => {
    const f = await bar();
    act(() => f.box(MESSAGE));
    act(() => button()!.click());
    expect(f.ofType("dont_send")).toEqual([{ t: "dont_send", id: "p1" }]);
    act(() => f.box({ t: "pending_done", id: "p1", outcome: "failed", message: "I don't know if it went. Check Harbor's chat." }));
    expect(card()!.textContent).toContain("I don't know if it went. Check Harbor's chat.");
  });
});

describe("the bar's line", () => {
  it("is replaced, not added to, when the box says the same line again, and keeps its line breaks", async () => {
    const f = await bar();
    act(() => f.box({ t: "said", id: "s1", text: "Harbor merged the calendar fix." }));
    const list = "Harbor merged the calendar fix.\nLantern finished the export task.";
    act(() => f.box({ t: "said", id: "s1", text: list }));
    expect(q(".voice-bar-line")!.textContent).toBe(list);
  });
});

describe("show_question in the window", () => {
  const at = (view: Place["view"]): Place => ({ view, page: null, window: null, draftId: null });
  const host = (showQuestion: (key: string) => Promise<"card" | "chat">) =>
    setWindowHost({ showQuestion, clearOverlays() {}, openProject() {}, openHome() {}, openPage() {}, restore: async () => {} });

  it("answers ok once the card is drawn on Home", async () => {
    host(async () => {
      noteScreen(at({ page: "home" }));
      setTimeout(() => (document.body.innerHTML = '<article data-testid="wm-decision" data-key="question:q1"></article>'), 0);
      return "card";
    });
    noteScreen(at(null));
    expect(await runWindowCommand("show_question", { id: "question:q1" })).toEqual({ ok: true });
  });

  it("never says ok without the card, and passes on why it couldn't open", async () => {
    vi.useFakeTimers();
    host(async () => "card");
    noteScreen(at({ page: "home" }));
    const late = runWindowCommand("show_question", { id: "question:q1" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await late).toMatchObject({ ok: false, message: "The screen didn’t open." });
    host(async () => Promise.reject(new Error("That question is no longer there.")));
    expect(await runWindowCommand("show_question", { id: "question:q1" })).toMatchObject({ ok: false, message: "That question is no longer there." });
  });
});
