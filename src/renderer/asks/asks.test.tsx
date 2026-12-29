// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_ASKS_LIST, type AsksChangedHint, type AsksList } from "../../shared/askTypes";
import { AskList } from "./AskList";
import { StoppedCard } from "./LineParts";
import { useAsks } from "./useAsks";
import { findAskLine, openPing } from "../work/pingLink";
import { useStore } from "../store";

// the few helpers these tests need, on React's own act()
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let roots: Root[] = [];
function render(el: ReactElement) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  act(() => root.render(el));
  return (next: ReactElement) => act(() => root.render(next));
}
function renderHook<T>(use: (p: { p: string | null }) => T, { initialProps }: { initialProps: { p: string | null } }) {
  const result = {} as { current: T };
  const Probe = (props: { p: string | null }) => ((result.current = use(props)), null);
  const rerender = render(<Probe {...initialProps} />);
  return { result, rerender: (next: { p: string | null }) => rerender(<Probe {...next} />) };
}
function cleanup() {
  roots.forEach((r) => act(() => r.unmount()));
  roots = [];
  document.body.innerHTML = "";
}
const find = (text: string) => [...document.querySelectorAll<HTMLElement>("body *")].find((e) => e.textContent === text) ?? null;
const screen = {
  queryByText: find,
  getByText: (t: string) => find(t)!,
  getAllByRole: (_role: string) => [...document.querySelectorAll("h4")],
  getByRole: (_role: string) => document.querySelector("[role=alert]")!,
};
const fireEvent = {
  click: (el: Element) => act(() => void el.dispatchEvent(new MouseEvent("click", { bubbles: true }))),
  keyDown: (el: Element, init: KeyboardEventInit) => act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }))),
};
const waitFor = (check: () => unknown) =>
  vi.waitFor(async () => {
    await act(async () => {});
    check();
  });

let observed: Array<{ el: Element; cb: IntersectionObserverCallback }> = [];
const onScreen = (id: string) =>
  act(() => {
    for (const o of observed) if ((o.el as HTMLElement).dataset.askRow === id) o.cb([{ target: o.el, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
  });

let list: AsksList;
let hint: (p: AsksChangedHint) => void;
let stream: (ev: { sub: string }) => void;
const api = {
  asksList: vi.fn(async () => list),
  asksSeen: vi.fn(async () => ({ ok: true as const })),
  onStreamEvent: (cb: (ev: { sub: string }) => void) => {
    stream = cb;
    return () => {};
  },
  onAsksChanged: (cb: (p: AsksChangedHint) => void) => {
    hint = cb;
    return () => {};
  },
};
const toast = vi.fn();
const showWhere = vi.fn(async () => {});
const showCard = vi.fn(async () => {});

beforeEach(() => {
  list = EXAMPLE_ASKS_LIST;
  observed = [];
  vi.clearAllMocks();
  useStore.setState({ pushAppToast: toast, sideChats: true });
  (window as unknown as { api: unknown }).api = api;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(private cb: IntersectionObserverCallback) {}
      observe(el: Element) {
        observed.push({ el, cb: this.cb });
      }
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const hook = (project: string | null = "harbor") => renderHook(({ p }) => useAsks({ project: p, uploadProject: "harbor", showWhere, showCard }), { initialProps: { p: project } });
const line = (id: string) => EXAMPLE_ASKS_LIST.asks.find((a) => a.id === id)!;
const DONE = "ask_4e5f6a7b8c9d";
const CALENDAR = "ask_1b2c3d4e5f6a";

describe("the list", () => {
  const list = (asks = EXAMPLE_ASKS_LIST.asks) => render(<AskList asks={asks} openId={null} onOpen={() => {}} onSeen={() => {}} />);
  const texts = (selector: string) => [...document.querySelectorAll(selector)].map((e) => e.textContent);

  it("lists each state under its heading, the newly done ones first and Waiting folded after Running", () => {
    list();
    expect(texts(".asks-scroll h4")).toEqual(["Done since you last looked", "Needs you", "Didn’t finish", "Running", "Waiting · 1", "Done earlier · 1"]);
    expect(screen.queryByText("Reviews from past guests")).toBeNull();
    expect(screen.queryByText("Shorter sign-up")).toBeNull();
    const [fold, earlier] = document.querySelectorAll(".asks-fold");
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Reviews from past guests")).toBeTruthy();
    // calm, not the warning colour
    expect(document.querySelector('[data-state="waiting"] .wm-logo')!.getAttribute("data-state")).toBe("idle");
    expect(screen.queryByText("Shorter sign-up")).toBeNull();
    fireEvent.click(earlier);
    expect(screen.getByText("Shorter sign-up")).toBeTruthy();
  });

  it("opens Waiting when nothing is running, Done earlier when nothing waits either, until pressed", () => {
    const of = (...states: string[]) => EXAMPLE_ASKS_LIST.asks.filter((a) => states.includes(a.state));
    const element = (asks: typeof EXAMPLE_ASKS_LIST.asks) => <AskList asks={asks} openId={null} onOpen={() => {}} onSeen={() => {}} />;
    const folds = () => [...document.querySelectorAll(".asks-fold")].map((e) => [e.textContent, e.getAttribute("aria-expanded")]);
    const rerender = render(element(of("needs", "waiting", "earlier")));
    expect(folds()).toEqual([["Waiting · 1", "true"], ["Done earlier · 1", "false"]]);
    rerender(element(of("needs", "earlier")));
    expect(folds()).toEqual([["Done earlier · 1", "true"]]);
    rerender(element(of("running", "waiting", "earlier")));
    expect(folds()).toEqual([["Waiting · 1", "false"], ["Done earlier · 1", "false"]]);
    fireEvent.click(document.querySelectorAll(".asks-fold")[1]);
    rerender(element(of("waiting", "earlier")));
    expect(folds()).toEqual([["Waiting · 1", "true"], ["Done earlier · 1", "true"]]);
    fireEvent.click(document.querySelector(".asks-fold")!);
    expect(folds()[0]).toEqual(["Waiting · 1", "false"]);
  });

  it("leaves Waiting out of the narrow bar's counts", () => {
    list();
    expect(texts(".asks-bar-btn span")).toEqual(["1 done", "1 needs you", "1 didn’t finish", "1 running"]);
  });

  it("lists a line that needs an action but has no question card under Needs you, with the action", () => {
    list([{ ...line(CALENDAR), state: "needs", line: "Paste the text on your profile" }]);
    expect(texts(".asks-scroll h4, .asks-sub")).toEqual(["Needs you", "Paste the text on your profile"]);
  });

  it("adds the date a line waits for, unless its sentence names one", () => {
    const waits = (id: string, words: string) => ({ ...line(CALENDAR), id, state: "waiting" as const, line: words, until: new Date(2031, 0, 15, 12).getTime() });
    list([waits("a", "The printer's delivery."), waits("b", "The printer, due 15 January")]);
    const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(new Date(2031, 0, 15));
    expect(texts(".asks-sub")).toEqual([`The printer's delivery · ${day}`, "The printer, due 15 January"]);
  });

  // criterion 16
  it("sends seen only once a finished line is on screen, and once", () => {
    const seen = vi.fn();
    render(<AskList asks={EXAMPLE_ASKS_LIST.asks} openId={null} onOpen={() => {}} onSeen={seen} />);
    expect(seen).not.toHaveBeenCalled();
    onScreen(DONE);
    expect(seen).toHaveBeenCalledWith(DONE);
  });
});

describe("useAsks", () => {
  it("is off where the box says so", async () => {
    list = { enabled: false };
    const h = hook();
    await waitFor(() => expect(api.asksList).toHaveBeenCalled());
    expect(h.result.current.on).toBe(false);
  });

  it("passes the finish sentences on for the main conversation", async () => {
    const h = hook();
    await waitFor(() => expect(h.result.current.finishes).toEqual(EXAMPLE_ASKS_LIST.finishes));
  });

  // criterion 16
  it("lists a line in a state it doesn't know (an older box's) under Waiting, with Waiting's words and mark", async () => {
    list = { ...EXAMPLE_ASKS_LIST, asks: [{ ...line(CALENDAR), state: "notmoving" as never, line: "Nothing has moved" }] };
    const { result } = hook();
    await waitFor(() => expect(result.current.asks).toHaveLength(1));
    expect(result.current.asks[0].state).toBe("waiting");
    render(<AskList asks={result.current.asks} openId={null} onOpen={() => {}} onSeen={() => {}} />);
    expect([...document.querySelectorAll(".asks-fold")].map((e) => e.textContent)).toEqual(["Waiting · 1"]);
    const mark = document.querySelector('[data-state="waiting"] .wm-logo')!;
    expect([mark.getAttribute("data-state"), mark.getAttribute("aria-label")]).toEqual(["idle", "Waiting"]);
    expect(screen.getByText("Nothing has moved")).toBeTruthy();
  });

  it("keeps a line shown as done in place until the next visit, then moves it", async () => {
    const h = hook();
    await waitFor(() => expect(h.result.current.on).toBe(true));
    act(() => h.result.current.seen(DONE));
    act(() => h.result.current.seen(DONE));
    expect(api.asksSeen.mock.calls).toEqual([[{ ask: DONE }]]);
    list = { ...EXAMPLE_ASKS_LIST, asks: EXAMPLE_ASKS_LIST.asks.map((a) => (a.id === DONE ? { ...a, state: "earlier", seen: true } : a)) };
    await act(async () => hint({ project: "harbor" }));
    const state = () => h.result.current.asks.find((a) => a.id === DONE)!.state;
    expect(state()).toBe("done");
    h.rerender({ p: null });
    h.rerender({ p: "harbor" });
    await waitFor(() => expect(state()).toBe("earlier"));
  });

  it("reads the list again after a reconnect", async () => {
    const h = renderHook(({ p }) => useAsks({ project: p, uploadProject: null, showWhere, showCard }), { initialProps: { p: "envie" } });
    await waitFor(() => expect(h.result.current.asks.length).toBeGreaterThan(1));
    list = { ...EXAMPLE_ASKS_LIST, asks: EXAMPLE_ASKS_LIST.asks.slice(0, 1) };
    act(() => stream({ sub: "resync" }));
    await waitFor(() => expect(h.result.current.asks).toHaveLength(1));
  });
  it("keeps the last list and says why when a re-read fails", async () => {
    const h = hook();
    await waitFor(() => expect(h.result.current.on).toBe(true));
    api.asksList.mockRejectedValueOnce(new Error("Couldn't load the list. Try again"));
    await act(async () => hint({ project: "harbor" }));
    expect(h.result.current.on).toBe(true);
    expect(toast).toHaveBeenCalledWith({ tone: "error", message: "Couldn't load the list. Try again" });
  });

  // criterion 13
  it("opens a line in place of the conversation and keeps its panel after going back", async () => {
    const h = hook();
    await waitFor(() => expect(h.result.current.on).toBe(true));
    act(() => h.result.current.open(line(CALENDAR)));
    expect(h.result.current.openId).toBe(CALENDAR);
    await waitFor(() => expect(h.result.current.visited.map((v) => v.line.id)).toEqual([CALENDAR]));
    act(() => h.result.current.back());
    expect(h.result.current.openId).toBeNull();
    expect(h.result.current.visited).toHaveLength(1);
  });

  it("goes back on Escape, but not when a menu took the key", async () => {
    const h = hook();
    await waitFor(() => expect(h.result.current.on).toBe(true));
    act(() => h.result.current.open(line(CALENDAR)));
    const menu = document.body.appendChild(Object.assign(document.createElement("div"), { role: "menu" }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(h.result.current.openId).toBe(CALENDAR);
    menu.remove();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(h.result.current.openId).toBeNull();
  });

  // criterion 17
  it("opens something done on the spot in the main conversation at its message", async () => {
    const h = hook();
    await waitFor(() => expect(h.result.current.on).toBe(true));
    act(() => h.result.current.open(line(DONE)));
    expect(showWhere).toHaveBeenCalledWith("harbor", { sessionId: "ses_main", messageId: "msg_prices" });
    expect(h.result.current.openId).toBeNull();
  });
});

describe("a question card no line shows", () => {
  const CARD = { id: "sq_1", title: "Price list import", line: "Which price wins?", movedAt: 1798400000000, open: { sessionId: "ses_main" } };
  const texts = (selector: string) => [...document.querySelectorAll(selector)].map((e) => e.textContent);
  const shown = async (cards: Extract<AsksList, { enabled: true }>["cards"], asks = EXAMPLE_ASKS_LIST.asks) => {
    list = { ...EXAMPLE_ASKS_LIST, asks, cards };
    const h = hook();
    await waitFor(() => expect(h.result.current.on).toBe(true));
    return h;
  };
  const draw = (h: Awaited<ReturnType<typeof shown>>) => render(<AskList asks={h.result.current.rows} openId={null} onOpen={h.result.current.openRow} onSeen={() => {}} />);

  it("is a row of Needs you, counted with the lines there, and pressing it opens the conversation that has it", async () => {
    const h = await shown([CARD]);
    draw(h);
    expect(texts(".asks-bar-btn [data-state=needs]")).toEqual(["2 needs you"]);
    expect(texts('.asks-row[data-state="needs"] .asks-title')).toEqual(["Price list import", line("ask_0a1b2c3d4e5f").title]);
    const row = document.querySelector('[data-ask-row="sq_1"]')!;
    expect(row.querySelector(".asks-sub")!.textContent).toBe("Which price wins?");
    const sought = vi.fn();
    window.addEventListener("manta-scroll-to-question", (e) => sought((e as CustomEvent).detail), { once: true });
    fireEvent.click(row);
    expect(sought).toHaveBeenCalledWith({ sessionId: "ses_main", questionId: "sq_1" });
    expect(showCard).toHaveBeenCalledWith("harbor", { sessionId: "ses_main" });
    // answered, withdrawn or lapsed: the next read has no card
    list = EXAMPLE_ASKS_LIST;
    await act(async () => hint({ project: "harbor" }));
    expect(h.result.current.rows.map((r) => r.id)).not.toContain("sq_1");
  });

  it("shows the list for cards alone", async () => {
    const h = await shown([CARD], []);
    expect(h.result.current.rows.map((r) => r.id)).toEqual(["sq_1"]);
    // the conversation keeps its own task cards
    expect(h.result.current.main).toBeUndefined();
  });

  it("opens the line when the card is in a line's own conversation", async () => {
    const h = await shown([{ ...CARD, open: { sessionId: "ses_calendar", ask: CALENDAR } }]);
    draw(h);
    fireEvent.click(document.querySelector('[data-ask-row="sq_1"]')!);
    expect(h.result.current.openId).toBe(CALENDAR);
    expect(showCard).not.toHaveBeenCalled();
  });

  it("says why when it can't be opened", async () => {
    showCard.mockRejectedValueOnce(new Error("that conversation isn’t open any more"));
    const h = await shown([CARD]);
    draw(h);
    fireEvent.click(document.querySelector('[data-ask-row="sq_1"]')!);
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ tone: "error", message: "Couldn’t open “Price list import”: that conversation isn’t open any more" }));
  });
});

// criterion 21
describe("a notification", () => {
  beforeEach(() => Object.assign(api, { workHome: async () => ({ projects: [{ slug: "harbor" }] }) }));

  it("finds the line of a working conversation and of its question", async () => {
    expect(await findAskLine({ project: null, sessionId: "ses_calendar", key: null })).toEqual({ project: "harbor", id: CALENDAR });
    expect(await findAskLine({ project: "harbor", sessionId: null, key: "question:tq_1" })).toEqual({ project: "harbor", id: "ask_0a1b2c3d4e5f" });
    expect(await findAskLine({ project: "harbor", sessionId: "ses_main", key: null })).toBeNull();
  });

  it("finds the line that holds any of its work items' questions", async () => {
    api.asksList.mockResolvedValueOnce({ enabled: true, asks: [{ id: "ask_1", open: { sessionId: "ses_a" }, held: ["itm_1", "itm_2"] }] } as never);
    expect(await findAskLine({ project: "harbor", sessionId: null, key: "wait:itm_2:7" })).toEqual({ project: "harbor", id: "ask_1" });
  });

  it("about a line's question opens that line instead of Home", async () => {
    const deps = { goHome: vi.fn(), openProject: vi.fn(), openAsk: vi.fn(), report: vi.fn() };
    await openPing({ kind: "decision", key: "question:tq_1" }, "harbor", deps);
    expect(deps.openAsk).toHaveBeenCalledWith("harbor", "ask_0a1b2c3d4e5f");
    expect(deps.goHome).not.toHaveBeenCalled();
  });
  it("with side chats off goes Home at once, asking the box nothing", async () => {
    useStore.setState({ sideChats: false });
    const d = { goHome: vi.fn(), openProject: vi.fn(), openAsk: vi.fn(), report: vi.fn() };
    const done = openPing({ kind: "decision", key: "question:que_1" }, "envie", d);
    expect(d.goHome).toHaveBeenCalled();
    await done;
    expect(api.asksList).not.toHaveBeenCalled();
  });
  it("whose line can't be looked up goes Home without a word about lines", async () => {
    api.asksList.mockRejectedValueOnce(new Error("box unreachable"));
    const d = { goHome: vi.fn(), openProject: vi.fn(), openAsk: vi.fn(), report: vi.fn() };
    await openPing({ kind: "decision", key: "question:que_1" }, "envie", d);
    expect(d.goHome).toHaveBeenCalled();
    expect(d.report).not.toHaveBeenCalled();
  });
});

describe("It stopped here", () => {
  it("sends the user's words for each button", async () => {
    for (const [button, words] of [["Run again", "Run it again"], ["Drop", "Drop this one"]]) {
      const send = vi.fn(async () => {});
      render(<StoppedCard send={send} />);
      await act(async () => void fireEvent.click(screen.getByText(button)));
      expect(send).toHaveBeenCalledWith(words);
      cleanup();
    }
  });

  it("says why when the message can't be sent, and can be pressed again", async () => {
    render(<StoppedCard send={async () => Promise.reject(new Error("offline"))} />);
    await act(async () => void fireEvent.click(screen.getByText("Run again")));
    expect(screen.getByRole("alert").textContent).toBe("Couldn't send the message: offline");
    expect((screen.getByText("Run again").closest("button") as HTMLButtonElement).disabled).toBe(false);
  });
});
