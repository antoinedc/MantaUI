// @vitest-environment jsdom
//
// Work modes P10 (docs/superpowers/specs/2026-12-19-work-modes-ui-build.md §6, A10.1): Settings in the work-modes look. Same sections, same settings, same behaviour; the only move is a custom endpoint's Refresh into its "Models and prices" fold.
// jsdom has no cascade, so what is asserted here is the markup and that every control still does its work; the pixels are judged in scripts/visual/wm-settings.mjs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { installMockApi, mount, resetStore, type Harness } from "./testHarness";
import { useStore } from "./store";
import { Settings } from "./Settings";
import { WORK_READS_CAPABILITY } from "./work/workModes";
import { invalidateCachedResource } from "./useCachedResource";
import { SETTING_SECTIONS, type SettingSectionId } from "../shared/settingsSchema";
import { effectiveOf } from "./settings/AutonomyCard";
import { BACKGROUND_WORK_ANCHOR_ID, clearBackgroundWorkFocus, openBackgroundWorkSettings } from "./useBackgroundStatus";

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
  serversList: () => Promise.resolve({ canAdd: true, servers: [], adding: [], box: { name: "my-box", running: 0, places: 4, cpuPct: null, memUsedPct: null, diskFreeGb: null } }),
};

let h: Harness | null = null;
async function open(section: SettingSectionId, extra: Record<string, unknown> = {}) {
  const { api } = installMockApi({ ...API, ...extra });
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

// Each test mounts the whole Settings window (up to twelve times in the section loops) over real timers.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  resetStore();
});
afterEach(() => {
  h?.unmount();
  h = null;
});

describe("A10.1 the one row pattern in every section", () => {
  it("names the section as the page heading and frames each group as a hairline card of rows", async () => {
    for (const s of SETTING_SECTIONS) {
      await open(s.id);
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
    await open("models");
    const row = Array.from(root().querySelectorAll(".wm-srow")).find((r) => r.textContent?.includes("Prompt cache TTL"))!;
    expect(row, "the cache TTL row").toBeTruthy();
    expect(row.querySelector(".wm-sname")?.textContent).toBe("Prompt cache TTL");
    expect(row.querySelector(".wm-shelp")?.textContent).toMatch(/How long Anthropic keeps/);
    expect(row.querySelector(".wm-sctl [role='group']")).toBeTruthy();
  });

  const WINDOWS = [{ kind: "session", label: "5-hour window", pct: 42, tone: "under", resetsAt: Date.now() + 3_600_000 }];
  const withUsage = () => act(() => useStore.getState().setUsage([{ provider: "claude", providerIDs: ["anthropic"], windows: WINDOWS, fetchedAt: Date.now() }] as never));

  it("a subscription row shows its mark, name, state pill and a meter per window", async () => {
    await open("accounts", {
      accountsRowStates: () => Promise.resolve({ rows: { anthropic: { text: "In use", tone: "ok", control: "disconnect", registerLine: null } } }),
    });
    withUsage();
    await h!.flush();
    expect(root().querySelector(".wm-tile")?.textContent).toBe("C");
    expect(root().querySelector(".wm-pill")?.textContent).toBe("In use");
    const meter = root().querySelector('.wm-meter [role="meter"]')!;
    expect(meter.getAttribute("aria-valuenow")).toBe("42");
    expect(root().querySelector(".wm-meter-l")?.textContent).toBe("5-hour window");
  });

  it("Refresh moves into the endpoint's Models and prices fold and still probes", async () => {
    const { api } = await open("accounts");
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
    await open("accounts", seatsApi(calls));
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

});

describe("A10.1 Background work as drawn", () => {
  it("shows the level, the busy choice and the cap as rows and a meter of today's spend; the controls still save", async () => {
    const { api } = await open("background");
    expect(root().querySelectorAll(".wm-srow").length).toBeGreaterThanOrEqual(2);
    const meter = root().querySelector('.wm-meter [role="meter"]')!;
    expect(meter.getAttribute("aria-valuenow")).toBe("37");
    await click(button("Light"));
    expect(api.calls.configUpdate[0][0]).toEqual({ backgroundWork: { level: "light" } });
    const cap = root().querySelector<HTMLInputElement>("input[name='dailyCapUsd']")!;
    expect(root().querySelector(`label[for="${cap.id}"]`)?.textContent).toBe("API keys: daily cap");
  });

});

describe("review fixes", () => {
  const rowStates = (control: string, text: string) => ({ accountsRowStates: () => Promise.resolve({ rows: { voska: { text, tone: "danger", control, registerLine: null } } }) });

  it("an out-of-credit endpoint offers Try again and no Refresh, in the fold too", async () => {
    await open("accounts", rowStates("retry", "Out of credit"));
    expect(button("Try again")).toBeTruthy();
    expect(button("Refresh")).toBeUndefined();
    h!.unmount();
    h = null;
    await open("accounts", rowStates("none", "Auto needs prices"));
    expect(button("Refresh")!.closest("details.wm-fold")).toBeTruthy();
  });

  it("the older-box fallback reads the raw health the same way: out of credit hides Refresh", async () => {
    await open("accounts", { accountsRowStates: () => Promise.reject(new Error("unknown rpc channel")), accountHealth: () => Promise.resolve({ providers: { voska: { state: "out-of-credit" } }, endpoints: {} }) });
    expect(button("Refresh")).toBeUndefined();
  });

  it("a section card that draws nothing leaves no empty frame; once it has something it sits in a card", async () => {
    await open("sessions"); // the box has no autonomy channels: the card renders nothing
    const empty = Array.from(root().querySelectorAll(".wm-card")).filter((c) => c.childElementCount === 0);
    expect(empty).toHaveLength(0);
    expect(root().querySelector("[data-testid='autonomy-card']")).toBeNull();
    h!.unmount();
    h = null;
    await open("sessions", { agentsAutonomyGet: () => Promise.resolve({ mode: "balanced", overrides: {}, effective: effectiveOf({ mode: "balanced", overrides: {} }) }) });
    expect(root().querySelector(".wm-card [data-testid='autonomy-card']")).toBeTruthy();
  });

  it("with no budget meter to draw (a $0 cap) the month-spend line still shows", async () => {
    const status = (cap: number) => () =>
      Promise.resolve({ level: "normal", dailyCapUsd: cap, runWhenBusy: false, payg: { providers: ["VoskaAI"], usdToday: 0, usdMonth: 112.5 }, plans: [{ adapter: "claude", planLabel: "Max 20x", fallback: false, windows: [], paused: null }], waitingBatch: [], byWork: [] });
    await open("background", { backgroundStatus: status(0) });
    expect(root().querySelector(".wm-meter")).toBeNull();
    expect(root().querySelector("[data-testid='background-work-payg-usage']")?.textContent).toMatch(/\$112\.50 this month/);
    h!.unmount();
    h = null;
    await open("background", { backgroundStatus: status(20) });
    expect(root().querySelector(".wm-meter")).toBeTruthy();
  });

  it("a usage window that has already ended reads — and not 0%", async () => {
    await open("accounts");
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
      await open("background");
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
