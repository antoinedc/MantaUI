// @vitest-environment jsdom
//
// Settings → Background work → Provider order (spec 2026-12-29-no-auto-model §5; design docs/screens/provider-order/design.md).

import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import type { HiddenWorkRow, ProviderOrderList, ProviderOrderRow } from "../../shared/types";
import { buttonByText, mountWithMockApi, type Harness, type MockApi } from "../testHarness";
import { BACKGROUND_WORK_ANCHOR_ID } from "../useBackgroundStatus";
import { ProviderOrderCard } from "./ProviderOrderCard";

const prov = (id: string, name: string, over: Partial<ProviderOrderRow> = {}): ProviderOrderRow => ({ id, name, billing: "subscription", state: "ready", ...over });
const job = (id: string, name: string, over: Partial<HiddenWorkRow> = {}): HiddenWorkRow => ({
  id, name, strength: "standard", model: { key: "anthropic/s", name: "Sonnet", providerID: "anthropic" }, passedOver: [], ...over,
});
const claude = prov("anthropic", "Claude");
const gpt = prov("openai", "ChatGPT");
const router = prov("openrouter", "OpenRouter", { billing: "pay-per-token" });
const list = (over: Partial<ProviderOrderList> = {}): ProviderOrderList => ({ providers: [claude, gpt, router], work: [job("grading", "Grading test runs")], custom: true, version: "v1", ...over });

describe("Settings → Background work → Provider order", () => {
  let h: Harness | null = null;
  let api: MockApi;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function open(overrides: Record<string, unknown> = {}) {
    ({ h, api } = await mountWithMockApi(<ProviderOrderCard budget={<div data-testid="budget">budget</div>} />, {
      providersOrderList: () => Promise.resolve(list()),
      providersOrderSave: () => Promise.resolve({ ok: true, version: "v2" }),
      onModelsUpdated: () => () => {},
      ...overrides,
    }));
  }
  const q = <T extends Element = HTMLElement>(sel: string) => h!.container.querySelector<T>(sel);
  const text = () => h!.container.textContent ?? "";
  const headings = () => [...h!.container.querySelectorAll("h2")].map((e) => e.textContent);
  const rows = () => [...h!.container.querySelectorAll<HTMLElement>('ol[aria-label="Provider order"] > li')];
  const ids = () => rows().map((r) => r.dataset.id);
  const uses = () => [...h!.container.querySelectorAll<HTMLElement>('ul[aria-label="Which model does what"] > li')].map((e) => e.textContent ?? "");
  const arrow = (label: string) => q<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const notice = () => q('[data-testid="provider-order-notice"]')?.textContent;
  async function press(el: HTMLElement | null | undefined) {
    expect(el, "expected the control to exist").toBeTruthy();
    await act(async () => {
      el!.focus();
      el!.click();
    });
    await h!.flush();
  }

  it("shows the order, the rule in the approved words, the models and the budget with its heading", async () => {
    await open();
    expect(headings()).toEqual(["Provider order", "Which model does what", "Budget"]);
    expect(ids()).toEqual(["anthropic", "openai", "openrouter"]);
    expect(rows()[2].textContent).toContain("Pay per token");
    expect(text()).toContain("For each job, Manta uses the first provider in your list with a model of the right size. If none has one, it uses the next stronger model available.");
    expect(text()).toContain("Your chats, tasks, agents and routines keep their own model, whatever the order.");
    expect(text()).toContain("A provider you connect later joins at the end.");
    expect(text()).toContain("Titles, handoffs and summaries use the Summary model, set under Models.");
    expect(uses()).toEqual(["SonnetClaudeGrading test runs"]);
    expect(arrow("Move Claude up")!.disabled).toBe(true);
    expect(arrow("Move OpenRouter down")!.disabled).toBe(true);
  });

  it("an order never set says subscriptions come first", async () => {
    await open({ providersOrderList: () => Promise.resolve(list({ custom: false })) });
    expect(text()).toContain("You haven't changed the order yet, so subscriptions come first.");
  });

  it("one provider has no arrows and says why", async () => {
    await open({ providersOrderList: () => Promise.resolve(list({ providers: [claude] })) });
    expect(h!.container.querySelectorAll("button")).toHaveLength(0);
    expect(text()).toContain("Only one provider is connected, so there is nothing to put in order.");
  });

  it("none connected: one card saying so, and no budget", async () => {
    await open({ providersOrderList: () => Promise.resolve(list({ providers: [], work: [] })) });
    expect(text()).toBe("No model providers are connected yet. The order, the models and the budget appear here once you connect one under Accounts.");
  });

  it("a skipped provider keeps its place and says why and until when", async () => {
    const providers = [
      prov("a", "A", { state: "at-limit", resetsAt: Date.now() + 90_000 }),
      prov("b", "B", { state: "at-limit" }),
      prov("c", "C", { state: "signed-out" }),
      prov("d", "D", { state: "no-credit", billing: "pay-per-token" }),
      prov("e", "E", { state: "unavailable", billing: "unknown" }),
      prov("f", "F", { state: "no-model" }),
    ];
    await open({ providersOrderList: () => Promise.resolve(list({ providers })) });
    const said = rows().map((r) => r.textContent ?? "");
    expect(said[0]).toMatch(/Plan limit used up · resets in .*Subscription · skipped until then/);
    expect(said[1]).toContain("Plan limit used upSubscription · skipped until it resets");
    expect(said[2]).toContain("Sign-in expiredSubscription · skipped until you sign in again under Accounts");
    expect(said[3]).toContain("Out of creditPay per token · skipped until you add credit");
    expect(said[4]).toContain("Not respondingskipped until it answers");
    expect(said[5]).toContain("No models to useSubscription · skipped until one is ticked as Sub under Models");
  });

  it("says under the jobs why a provider higher up was passed over, strongest jobs first", async () => {
    const onOpenAI = { key: "openai/g", name: "GPT", providerID: "openai" };
    const work = [
      job("notes", "Notes", { strength: "light", model: onOpenAI, passedOver: [{ providerID: "anthropic", reason: "only-stronger" }] }),
      job("rules", "Rules", { strength: "strong", model: onOpenAI, passedOver: [{ providerID: "anthropic", reason: "not-strong-enough" }] }),
      job("curation", "Tidying", { model: { key: "openrouter/o", name: "Other", providerID: "openrouter" }, passedOver: [{ providerID: "anthropic", reason: "context" }, { providerID: "openai", reason: "context" }] }),
      job("grading", "Grading", { weaker: true }),
      job("capped", "Capped", { model: onOpenAI, passedOver: [{ providerID: "anthropic", reason: "at-limit" }] }),
    ];
    await open({ providersOrderList: () => Promise.resolve(list({ work })) });
    expect(uses()).toEqual([
      "GPTChatGPTRulesClaude comes first but has no model strong enough.",
      "OtherOpenRouterTidyingClaude and ChatGPT come first but have no model that can read enough at once.",
      "SonnetClaudeGradingA lighter model than this work normally gets. No provider has a stronger one it can use now.",
      "GPTChatGPTCappedClaude comes first but its model for this work is at its limit.",
      "GPTChatGPTNotesClaude comes first but only has stronger models than this work needs.",
    ]);
  });

  it("a model of a working provider that can't run is named as the reason; a skipped provider's row already says it", async () => {
    const onRouter = { key: "openrouter/o", name: "Other", providerID: "openrouter" };
    const over = (a: HiddenWorkRow["passedOver"][number]["reason"], b: HiddenWorkRow["passedOver"][number]["reason"]) => ({
      model: onRouter, passedOver: [{ providerID: "anthropic", reason: a }, { providerID: "openai", reason: b }],
    });
    const work = [job("a", "A", over("at-limit", "at-limit")), job("b", "B", over("unavailable", "at-limit")), job("c", "C", over("unavailable", "not-strong-enough"))];
    await open({ providersOrderList: () => Promise.resolve(list({ work })) });
    expect(uses()).toEqual([
      "OtherOpenRouterAClaude and ChatGPT come first but their models for this work are at their limit.",
      "OtherOpenRouterBChatGPT comes first but its model for this work is at its limit. Claude comes first but its model for this work isn't available right now.",
      "OtherOpenRouterCChatGPT comes first but has no model strong enough. Claude comes first but its model for this work isn't available right now.",
    ]);
    h!.unmount();
    const providers = [prov("anthropic", "Claude", { state: "at-limit" }), prov("openai", "ChatGPT", { state: "unavailable" }), router];
    await open({ providersOrderList: () => Promise.resolve(list({ providers, work: [work[1]] })) });
    expect(uses()).toEqual(["OtherOpenRouterB"]);
  });

  it("nothing fits because a working provider's model can't run: gives that reason", async () => {
    const none = (...passedOver: HiddenWorkRow["passedOver"]) => job("rules", "Rules", { model: null, passedOver });
    const capped = none({ providerID: "anthropic", reason: "at-limit" }, { providerID: "openai", reason: "not-strong-enough" }, { providerID: "openrouter", reason: "context" });
    await open({ providersOrderList: () => Promise.resolve(list({ work: [capped] })) });
    expect(uses()).toEqual(["No model nowRulesClaude's model for this work is at its limit. No other provider has one it can use now. Manta doesn't do this until one is back."]);
    h!.unmount();
    await open({ providersOrderList: () => Promise.resolve(list({ providers: [claude], work: [none({ providerID: "anthropic", reason: "unavailable" })] })) });
    expect(uses()).toEqual(["No model nowRulesClaude's model for this work isn't available right now. Manta doesn't do this until one is back."]);
  });

  it("nothing reads enough at once: says so", async () => {
    const passedOver = [claude, gpt, router].map((p) => ({ providerID: p.id, reason: "context" as const }));
    await open({ providersOrderList: () => Promise.resolve(list({ work: [job("tidying", "Tidying", { model: null, passedOver })] })) });
    expect(uses()).toEqual(["No model nowTidyingNone of the providers it can use now has a model that can read enough at once. Manta doesn't do this until one has."]);
  });

  it("nothing fits: says whether no provider is strong enough or every one is skipped", async () => {
    await open({ providersOrderList: () => Promise.resolve(list({ work: [job("rules", "Rules", { model: null })] })) });
    expect(uses()).toEqual(["No model nowRulesNone of the providers it can use now has a strong enough model. Manta doesn't do this until one has."]);
    h!.unmount();
    await open({ providersOrderList: () => Promise.resolve(list({ providers: [prov("a", "A", { state: "signed-out" })], work: [job("rules", "Rules", { model: null })] })) });
    expect(uses()).toEqual(["No model nowRulesEvery provider above is skipped right now. Manta doesn't do this until one is back."]);
  });

  it("a move saves the whole list at once, says so, reads the models again and keeps focus with the provider", async () => {
    let calls = 0;
    const after = list({ providers: [gpt, claude, router], version: "v2", work: [job("grading", "Grading test runs", { model: { key: "openai/g", name: "GPT", providerID: "openai" } })] });
    await open({ providersOrderList: () => Promise.resolve(calls++ ? after : list({ custom: false })) });
    await press(arrow("Move ChatGPT up"));
    expect(api.calls.providersOrderSave).toEqual([[{ order: ["openai", "anthropic", "openrouter"], version: "v1" }]]);
    expect(notice()).toBe("Saved");
    expect(ids()).toEqual(["openai", "anthropic", "openrouter"]);
    expect(uses()).toEqual(["GPTChatGPTGrading test runs"]);
    expect(q('[data-testid="provider-order-announce"]')!.textContent).toBe("ChatGPT moved to position 1 of 3");
    // at the top, "up" is disabled: focus goes to the row's other arrow
    expect(document.activeElement).toBe(arrow("Move ChatGPT down"));
  });

  it("while saving, the arrows are off and the model list is marked busy", async () => {
    await open({ providersOrderSave: () => new Promise(() => {}) });
    await press(arrow("Move ChatGPT up"));
    expect([...h!.container.querySelectorAll<HTMLButtonElement>("ol button")].every((b) => b.disabled)).toBe(true);
    expect(q('ul[aria-label="Which model does what"]')!.getAttribute("aria-busy")).toBe("true");
  });

  it.each([
    ["the box doesn't answer", () => Promise.reject(new Error("offline")), "Couldn't save the new order: the box didn't answer. The list is back to how it was; try again."],
    ["the box refuses", () => Promise.resolve({ ok: false, error: "Couldn't read your providers. Try again." }), "Couldn't save the new order: Couldn't read your providers. Try again. The list is back to how it was; try again."],
  ])("a failed save (%s) restores the order and says so", async (_name, providersOrderSave, said) => {
    await open({ providersOrderSave });
    await press(arrow("Move ChatGPT up"));
    expect(ids()).toEqual(["anthropic", "openai", "openrouter"]);
    expect(notice()).toBe(said);
    expect(arrow("Move ChatGPT up")!.disabled).toBe(false);
  });

  it("an out-of-date list is read again and the refusal says so", async () => {
    let calls = 0;
    await open({
      providersOrderList: () => Promise.resolve(calls++ ? list({ providers: [router, claude], version: "v9" }) : list()),
      providersOrderSave: () => Promise.resolve({ ok: false, stale: true, error: "changed" }),
    });
    await press(arrow("Move ChatGPT up"));
    expect(ids()).toEqual(["openrouter", "anthropic"]);
    expect(notice()).toBe("Not saved: the providers changed since you opened this. This is the current list; make your change again.");
  });

  it("an out-of-date list that can't be read again: puts the order back and says so", async () => {
    let calls = 0;
    await open({
      providersOrderList: () => (calls++ ? Promise.reject(new Error("offline")) : Promise.resolve(list())),
      providersOrderSave: () => Promise.resolve({ ok: false, stale: true, error: "changed" }),
    });
    await press(arrow("Move ChatGPT up"));
    expect(ids()).toEqual(["anthropic", "openai", "openrouter"]);
    expect(notice()).toBe("Not saved: the providers changed since you opened this, and the current list couldn't be read. Reopen this page to see it.");
  });

  it("a read that started before a move and ends after it doesn't undo the move", async () => {
    let changed: () => void = () => {};
    let endOld: (l: ProviderOrderList) => void = () => {};
    let calls = 0;
    const moved = list({ providers: [gpt, claude, router], version: "v2" });
    await open({
      providersOrderList: () => {
        calls++;
        return calls === 2 ? new Promise((r) => (endOld = r)) : Promise.resolve(calls === 1 ? list() : moved);
      },
      onModelsUpdated: (cb: () => void) => ((changed = cb), () => {}),
    });
    await act(async () => changed());
    await press(arrow("Move ChatGPT up"));
    await act(async () => endOld(list()));
    await h!.flush();
    expect(calls).toBe(3);
    expect(ids()).toEqual(["openai", "anthropic", "openrouter"]);
  });

  it("an update that arrives during a save doesn't read the list until the save has ended", async () => {
    let changed: () => void = () => {};
    let endSave: (r: unknown) => void = () => {};
    let calls = 0;
    await open({
      providersOrderList: () => Promise.resolve(calls++ ? list({ providers: [gpt, claude, router], version: "v2" }) : list()),
      providersOrderSave: () => new Promise((r) => (endSave = r)),
      onModelsUpdated: (cb: () => void) => ((changed = cb), () => {}),
    });
    await press(arrow("Move ChatGPT up"));
    await act(async () => changed());
    await h!.flush();
    expect(calls).toBe(1);
    await act(async () => endSave({ ok: true, version: "v2" }));
    await h!.flush();
    expect(calls).toBe(2);
    expect(ids()).toEqual(["openai", "anthropic", "openrouter"]);
    expect(notice()).toBe("Saved");
  });

  it("saved but the models can't be read again: says so and keeps the new order", async () => {
    let calls = 0;
    await open({ providersOrderList: () => (calls++ ? Promise.reject(new Error("offline")) : Promise.resolve(list({ custom: false }))) });
    await press(arrow("Move ChatGPT up"));
    expect(ids()).toEqual(["openai", "anthropic", "openrouter"]);
    expect(notice()).toBe("Saved, but the models below couldn't be read again. They update when you reopen this page.");
    // the order is the user's own now, whatever the failed read would have said
    expect(text()).toContain("A provider you connect later joins at the end.");
  });

  it("the box's models changing reads the list again", async () => {
    let changed: () => void = () => {};
    let calls = 0;
    await open({
      providersOrderList: () => Promise.resolve(calls++ ? list({ providers: [router] }) : list()),
      onModelsUpdated: (cb: () => void) => ((changed = cb), () => {}),
    });
    await act(async () => changed());
    await h!.flush();
    expect(ids()).toEqual(["openrouter"]);
  });

  it("a link to the budget keeps it in view once the groups above have arrived", async () => {
    let arrive: (l: ProviderOrderList) => void = () => {};
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    try {
      await open({ providersOrderList: () => new Promise((r) => (arrive = r)) });
      const anchor = document.createElement("span");
      anchor.id = BACKGROUND_WORK_ANCHOR_ID;
      anchor.tabIndex = -1;
      q('[data-testid="budget"]')!.append(anchor);
      anchor.focus();
      await act(async () => arrive(list()));
      expect(scrolled).toEqual([BACKGROUND_WORK_ANCHOR_ID]);
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("loading shows a placeholder, and the budget at once", async () => {
    await open({ providersOrderList: () => new Promise(() => {}) });
    expect(q('[data-testid="provider-order-loading"]')).toBeTruthy();
    expect(q('[data-testid="budget"]')).toBeTruthy();
  });

  it.each([
    ["the box's sentence", () => Promise.resolve({ providers: [], work: [], custom: false, error: "Couldn't read your providers. Try again." }), "Couldn't read your providers. Try again."],
    ["no answer", () => Promise.reject(new Error("offline")), "Couldn't load your providers: the box didn't answer."],
  ])("a load error (%s) offers Try again, with the budget still there", async (_name, failing, said) => {
    let calls = 0;
    await open({ providersOrderList: () => (calls++ ? Promise.resolve(list()) : failing()) });
    expect(q('[role="alert"]')!.textContent).toContain(said);
    expect(q('[data-testid="budget"]')).toBeTruthy();
    await press(buttonByText(h!, "Try again"));
    expect(ids()).toHaveLength(3);
  });

  it("an older box: neither group, and no Budget heading", async () => {
    await open({ providersOrderList: () => Promise.reject(new Error("unknown rpc channel: providers:order-list")) });
    expect(headings()).toEqual([]);
    expect(text()).toBe("budget");
  });
});
