// @vitest-environment jsdom
//
// Work modes P10 (docs/superpowers/specs/2026-12-19-work-modes-ui-build.md §6, A10.1): Settings restyled behind the work-modes switch. Same sections, same settings,
// same behaviour; the only move is a custom endpoint's Refresh into its "Models and prices" fold. With the switch off nothing is different from today (the existing
// Settings tests, which run with it off, pass unchanged). jsdom has no cascade, so what is asserted here is the markup the switch produces and that every control still
// does its work; the pixels are judged in scripts/visual/wm-settings.mjs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "./testHarness";
import { useStore } from "./store";
import { Settings } from "./Settings";
import { WORK_READS_CAPABILITY, setWorkModesConfig } from "./work/workModes";
import { invalidateCachedResource } from "./useCachedResource";
import { SETTING_SECTIONS, type SettingSectionId } from "../shared/settingsSchema";
import { effectiveOf } from "./settings/AutonomyCard";
import { BACKGROUND_WORK_ANCHOR_ID, clearBackgroundWorkFocus, openBackgroundWorkSettings } from "./useBackgroundStatus";

const caps = (ids: string[]) => useStore.getState().setBoxCapabilities({ state: "loaded", ids, loadedOnce: true });

/** The switch on is: asked for (config key) AND offered by the box (`work-reads-1`). */
function switchOn(on: boolean) {
  setWorkModesConfig(on);
  act(() => caps(on ? [WORK_READS_CAPABILITY] : []));
}

const STATUS = { action: "status" as const, providers: [{ id: "anthropic", label: "Claude", plan: "Max 20x", console: null, docs: "", connected: true }] };
const VOSKA = { id: "voska", name: "VoskaAI", baseURL: "https://api.voska.org/v1", hasApiKey: true, enabledModels: ["alpha"] };
const API = {
  configGet: () => Promise.resolve({}),
  getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
  getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
  opencodeProviderAuth: () => Promise.resolve(STATUS),
  opencodeGetProviders: () => Promise.resolve([VOSKA]),
  accountHealth: () => Promise.resolve({ providers: {}, endpoints: {} }),
  opencodeDiscoverModels: () => Promise.resolve({ ok: true, models: [{ id: "alpha" }, { id: "beta" }] }),
  backgroundStatus: () =>
    Promise.resolve({
      level: "normal",
      dailyCapUsd: 20,
      runWhenBusy: false,
      payg: { providers: ["VoskaAI"], usdToday: 7.4, usdMonth: 100 },
      plans: [{ adapter: "claude", planLabel: "Max 20x", fallback: false, windows: [], paused: null }],
      waitingBatch: [],
      byWork: [],
    }),
  configUpdate: () => Promise.resolve({}),
  // the box's own answers for what Settings reads on open (the mock otherwise answers undefined, which the Extensions section does not take)
  apiVersion: () => Promise.resolve({ capabilities: [WORK_READS_CAPABILITY, "accounts-copy-1"] }),
  accountsRowStates: () => Promise.resolve({ rows: {} }),
  forgeStatus: () => Promise.resolve({ connected: false }),
  forgeRulesList: () => Promise.resolve([]),
  pluginsRegistry: () => Promise.resolve([]),
  opencodeReferences: () => Promise.resolve([]),
  launchersList: () => Promise.resolve([]),
};

let h: Harness | null = null;
async function open(section: SettingSectionId, on: boolean, extra: Record<string, unknown> = {}) {
  const { api } = installMockApi({ ...API, ...extra });
  switchOn(on);
  invalidateCachedResource("accounts");
  h = mount(<Settings onClose={() => {}} initialSection={section} />);
  await h.flush();
  await h.flush();
  // wrapped: the mock api answers every property with a function, so awaiting it directly would wait for a `then` that never settles
  return { api };
}
const root = () => h!.container.querySelector<HTMLElement>('[role="dialog"][aria-labelledby="settings-title"]')!;
const click = async (el: Element | null | undefined) => {
  expect(el, "the control exists").toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await h!.flush();
};
const button = (text: string) => Array.from(root().querySelectorAll("button")).find((b) => (b.textContent ?? "").trim() === text);

/** Every control a person can reach in the panel, as "kind:name": what must be the same with the switch on and off. */
function controls(): string[] {
  const panel = root().querySelector('[role="tabpanel"]')!;
  const out: string[] = [];
  for (const el of Array.from(panel.querySelectorAll<HTMLElement>("button, input, select, textarea, [role='switch']"))) {
    const label = el.getAttribute("aria-label") ?? (el as HTMLInputElement).placeholder ?? "";
    const labelled = el.id ? panel.querySelector(`label[for="${el.id}"]`)?.textContent : "";
    const name = (label || labelled || el.textContent || "").trim();
    out.push(`${el.tagName.toLowerCase()}${el.getAttribute("type") ? `[${el.getAttribute("type")}]` : ""}:${name}`);
  }
  return out.sort();
}

// Each test mounts the whole Settings window (up to twelve times in the section loops) over real timers.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  resetStore();
});
afterEach(() => {
  h?.unmount();
  h = null;
  setWorkModesConfig(false);
});

const hooks = () => Array.from(root().querySelectorAll("*")).flatMap((e) => Array.from(e.classList)).filter((c) => c.startsWith("wm-"));

describe("A10.1 the switch off: Settings is today's", () => {
  it("carries no work-modes hook in any section", async () => {
    for (const s of SETTING_SECTIONS) {
      await open(s.id, false);
      expect(hooks(), s.id).toEqual([]);
      h!.unmount();
      h = null;
    }
  });
});

describe("A10.1 the switch on: the one row pattern in every section", () => {
  it("names the section as the page heading and frames each group as a hairline card of rows", async () => {
    for (const s of SETTING_SECTIONS) {
      await open(s.id, true);
      expect(root().classList.contains("wm-set"), s.id).toBe(true);
      expect(root().querySelector("h1.wm-set-h1")?.textContent, s.id).toBe(s.label);
      expect(root().querySelectorAll(".wm-card").length, `${s.id} has a card`).toBeGreaterThan(0);
      // a group whose name is the page's name does not repeat it
      expect(Array.from(root().querySelectorAll(".wm-group-h")).map((e) => e.textContent), s.id).not.toContain(s.label);
      h!.unmount();
      h = null;
    }
  });

  it("draws each setting as a row: label, the muted line, the control on the right", async () => {
    await open("models", true);
    const row = Array.from(root().querySelectorAll(".wm-srow")).find((r) => r.textContent?.includes("Prompt cache TTL"))!;
    expect(row, "the cache TTL row").toBeTruthy();
    expect(row.querySelector(".wm-sname")?.textContent).toBe("Prompt cache TTL");
    expect(row.querySelector(".wm-shelp")?.textContent).toMatch(/How long Anthropic keeps/);
    expect(row.querySelector(".wm-sctl [role='group']")).toBeTruthy();
  });

  it("every control reachable today is reachable in the same section", async () => {
    for (const s of SETTING_SECTIONS) {
      await open(s.id, false);
      const before = controls();
      h!.unmount();
      h = null;
      await open(s.id, true);
      expect(controls(), s.id).toEqual(before);
      h!.unmount();
      h = null;
    }
  });

  it("the text-and-button blocks become rows and keep their handlers (Reset all settings still asks first)", async () => {
    await open("general", true);
    const reset = button("Reset all settings…")!;
    expect(reset.closest(".wm-srow"), "Reset sits in a row").toBeTruthy();
    expect(reset.closest(".wm-srow")!.querySelector(".wm-sname")?.textContent).toBe("Reset all settings");
    await click(reset);
    expect(document.body.querySelector('[role="dialog"][aria-label="Reset all settings?"]')).toBeTruthy();
  });

  it("a text field is drawn as a row and still saves on blur", async () => {
    const { api } = await open("files", true);
    const label = Array.from(root().querySelectorAll("label")).find((l) => l.textContent === "Downloads directory")!;
    const input = document.getElementById(label.htmlFor) as HTMLInputElement;
    expect(input.closest(".wm-field"), "the field is a row").toBeTruthy();
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      input.focus();
      set.call(input, "/tmp/elsewhere");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
    });
    await h!.flush();
    expect(JSON.stringify(api.calls.configUpdate ?? [])).toContain("/tmp/elsewhere");
  });
});

describe("A10.1 Accounts as drawn", () => {
  const WINDOWS = [{ kind: "session", label: "5-hour window", pct: 42, tone: "under", resetsAt: Date.now() + 3_600_000 }];
  const withUsage = () => act(() => useStore.getState().setUsage([{ provider: "claude", providerIDs: ["anthropic"], windows: WINDOWS, fetchedAt: Date.now() }] as never));

  it("a subscription row shows its mark, name, state pill and a meter per window; off it shows none of them", async () => {
    await open("accounts", true, {
      accountsRowStates: () => Promise.resolve({ rows: { anthropic: { text: "In use", tone: "ok", control: "disconnect", registerLine: null } } }),
    });
    withUsage();
    await h!.flush();
    expect(root().querySelector(".wm-tile")?.textContent).toBe("C");
    expect(root().querySelector(".wm-pill")?.textContent).toBe("In use");
    const meter = root().querySelector('.wm-meter [role="meter"]')!;
    expect(meter.getAttribute("aria-valuenow")).toBe("42");
    expect(root().querySelector(".wm-meter-l")?.textContent).toBe("5-hour window");
    h!.unmount();
    h = null;
    await open("accounts", false, {
      accountsRowStates: () => Promise.resolve({ rows: { anthropic: { text: "In use", tone: "ok", control: "disconnect", registerLine: null } } }),
    });
    withUsage();
    expect(root().querySelector(".wm-tile, .wm-pill, .wm-meter")).toBeNull();
    expect(root().textContent).toContain("In use");
  });

  it("Refresh moves into the endpoint's Models and prices fold and still probes; off it stays on the row", async () => {
    const { api } = await open("accounts", true);
    const refresh = button("Refresh")!;
    const fold = refresh.closest("details.wm-fold");
    expect(fold, "Refresh is inside the fold").toBeTruthy();
    expect(fold!.querySelector("summary")?.textContent).toBe("Models and prices");
    await click(refresh);
    expect(api.calls.opencodeDiscoverModels).toHaveLength(1);
    expect(root().textContent).toContain("Discovered 2 models");
    // Send probe and Remove stay on the row; the model checklist is in the fold too
    expect(root().querySelector("[aria-label='Remove VoskaAI']")?.closest("details")).toBeNull();
    expect(fold!.textContent).toContain("alpha");
    h!.unmount();
    h = null;
    await open("accounts", false);
    expect(button("Refresh")!.closest("details")).toBeNull();
  });
});

describe("A10.1 Seats inline", () => {
  const view = (mode: "auto" | "manual") => {
    const seat = (id: string, live: boolean) => ({ id, label: id, email: `${id}@x.org`, status: "ok", live, windows: [], load: 10, fetchedAt: 1, conversations: 1 });
    return { provider: "claude", mode, activeSeatId: null, routingActive: true, nextSeatId: null, accounts: [{ id: "a", label: "A", orgName: null, plan: null, seats: [seat("s1", true), seat("s2", false)] }] };
  };
  const seatsApi = (calls: unknown[] = []) => ({
    accountsList: () => Promise.resolve({ providers: [view("auto")] }),
    accountsSetMode: (a: unknown) => {
      calls.push(a);
      return Promise.resolve(view("manual"));
    },
  });

  it("the Automatic / Manual choice sits in the Seats row and works before the list is opened", async () => {
    const calls: unknown[] = [];
    await open("accounts", true, seatsApi(calls));
    act(() => useStore.getState().setAccounts([view("auto")] as never));
    await h!.flush();
    const seats = root().querySelector(".wm-seats")!;
    expect(seats.querySelector(".wm-seats-name")?.textContent).toBe("Seats");
    expect(seats.querySelector(".wm-seats-help")?.textContent).toMatch(/^2 logins · Manta picks the least-used seat/);
    const manage = Array.from(seats.querySelectorAll("button")).find((b) => b.textContent === "Manage seats")!;
    expect(manage.getAttribute("aria-expanded")).toBe("false");
    await click(Array.from(seats.querySelectorAll("button")).find((b) => b.textContent === "Manual"));
    expect(calls).toEqual([{ provider: "claude", mode: "manual" }]);
    await click(manage);
    expect(manage.getAttribute("aria-expanded")).toBe("true");
    expect(seats.querySelector("[data-seat-id='s2']")).toBeTruthy();
  });

  it("off, the choice is inside the opened list, as today", async () => {
    await open("accounts", false, seatsApi());
    act(() => useStore.getState().setAccounts([view("auto")] as never));
    await h!.flush();
    expect(root().querySelector(".wm-seats")).toBeNull();
    expect(button("Automatic")).toBeUndefined();
    await click(root().querySelector("[data-testid='seats-panel-claude'] button[aria-expanded]"));
    expect(button("Automatic")).toBeTruthy();
  });
});

describe("A10.1 Background work as drawn", () => {
  it("shows the level, the busy choice and the cap as rows and a meter of today's spend; the controls still save", async () => {
    const { api } = await open("background", true);
    expect(root().querySelectorAll(".wm-srow").length).toBeGreaterThanOrEqual(2);
    const meter = root().querySelector('.wm-meter [role="meter"]')!;
    expect(meter.getAttribute("aria-valuenow")).toBe("37");
    await click(button("Light"));
    expect(api.calls.configUpdate[0][0]).toEqual({ backgroundWork: { level: "light" } });
    const cap = root().querySelector<HTMLInputElement>("input[name='dailyCapUsd']")!;
    expect(root().querySelector(`label[for="${cap.id}"]`)?.textContent).toBe("API keys: daily cap");
  });

  it("off, there is no meter and the card keeps its own frame", async () => {
    await open("background", false);
    expect(root().querySelector(".wm-meter, .wm-srow")).toBeNull();
    expect(root().querySelector("[data-testid='background-work-card'] > div.rounded-lg")).toBeTruthy();
  });
});

describe("review fixes", () => {
  const rowStates = (control: string, text: string) => ({ accountsRowStates: () => Promise.resolve({ rows: { voska: { text, tone: "danger", control, registerLine: null } } }) });

  it("an out-of-credit endpoint offers Try again and no Refresh, in the fold too", async () => {
    await open("accounts", true, rowStates("retry", "Out of credit"));
    expect(button("Try again")).toBeTruthy();
    expect(button("Refresh")).toBeUndefined();
    h!.unmount();
    h = null;
    await open("accounts", true, rowStates("none", "Auto needs prices"));
    expect(button("Refresh")!.closest("details.wm-fold")).toBeTruthy();
  });

  it("the older-box fallback reads the raw health the same way: out of credit hides Refresh", async () => {
    await open("accounts", true, { accountsRowStates: () => Promise.reject(new Error("unknown rpc channel")), accountHealth: () => Promise.resolve({ providers: { voska: { state: "out-of-credit" } }, endpoints: {} }) });
    expect(button("Refresh")).toBeUndefined();
  });

  it("a section card that draws nothing leaves no empty frame; once it has something it sits in a card", async () => {
    await open("sessions", true); // the box has no autonomy channels: the card renders nothing
    const empty = Array.from(root().querySelectorAll(".wm-card")).filter((c) => c.childElementCount === 0);
    expect(empty).toHaveLength(0);
    expect(root().querySelector("[data-testid='autonomy-card']")).toBeNull();
    h!.unmount();
    h = null;
    await open("sessions", true, { agentsAutonomyGet: () => Promise.resolve({ mode: "balanced", overrides: {}, effective: effectiveOf({ mode: "balanced", overrides: {} }) }) });
    expect(root().querySelector(".wm-card [data-testid='autonomy-card']")).toBeTruthy();
  });

  it("with no budget meter to draw (a $0 cap) the month-spend line still shows", async () => {
    const status = (cap: number) => () =>
      Promise.resolve({ level: "normal", dailyCapUsd: cap, runWhenBusy: false, payg: { providers: ["VoskaAI"], usdToday: 0, usdMonth: 112.5 }, plans: [{ adapter: "claude", planLabel: "Max 20x", fallback: false, windows: [], paused: null }], waitingBatch: [], byWork: [] });
    await open("background", true, { backgroundStatus: status(0) });
    expect(root().querySelector(".wm-meter")).toBeNull();
    expect(root().querySelector("[data-testid='background-work-payg-usage']")?.textContent).toMatch(/\$112\.50 this month/);
    h!.unmount();
    h = null;
    await open("background", true, { backgroundStatus: status(20) });
    expect(root().querySelector(".wm-meter")).toBeTruthy();
  });

  it("a usage window that has already ended reads — and not 0%", async () => {
    await open("accounts", true);
    act(() =>
      useStore.getState().setUsage([{ provider: "claude", providerIDs: ["anthropic"], windows: [{ kind: "session", label: "5-hour window", pct: 88, tone: "warn", resetsAt: Date.now() - 1000, stale: true }], fetchedAt: Date.now() }] as never),
    );
    await h!.flush();
    expect(root().querySelector(".wm-meter-v")?.textContent).toBe("—");
    expect(root().querySelector(".wm-meter [role='meter']")?.hasAttribute("aria-valuenow")).toBe(false);
  });

  it("the Background work link scrolls to and focuses its heading, a real box, not the display: contents wrapper", async () => {
    const scrolled: Element[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      clearBackgroundWorkFocus();
      openBackgroundWorkSettings();
      await open("background", true);
      const anchor = document.getElementById(BACKGROUND_WORK_ANCHOR_ID)!;
      expect(anchor, "the anchor exists").toBeTruthy();
      expect(anchor.classList.contains("wm-flat")).toBe(false);
      expect(anchor.tagName).toBe("SPAN");
      expect(scrolled).toContain(anchor);
      expect(document.activeElement).toBe(anchor);
    } finally {
      Element.prototype.scrollIntoView = original;
      clearBackgroundWorkFocus();
    }
  });
});
