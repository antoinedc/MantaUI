// @vitest-environment jsdom
//
// Regression tests for nested-modal Escape ownership inside Settings (BET-724,
// requested by BET-736). BET-724 made the Modal primitive own Escape / focus
// trap / restore, and Settings' own dialog is built on `useDialog` (not on
// Modal), so a confirm opened INSIDE Settings (a nested Modal rendered as a
// child of Settings' dialog) must own Escape and Tab — closing only the
// confirm, never the Settings dialog around it.
//
// Test-only file. Settings is not mounted anywhere else in the suite; this
// file mounts it for the first time via the shared testHarness `mount()` and
// stubs `window.api` with the installMockApi pattern, stubbing only the calls
// Settings makes on mount (getClientVersion / getServerVersion / configGet).
//
// Test 1 uses the "Reset all settings?" confirm (confirmReset): it sits on the
// default General tab, so no tab navigation is needed to reach its trigger.

import { describe, it, expect, afterEach } from "vitest";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mount, installMockApi, clickCheckbox, type Harness } from "./testHarness";
import { Settings } from "./Settings";
import { useStore } from "./store";

// The confirm used for test 1. "Reset all settings?" (confirmReset) opens from
// the default General tab's Danger zone.
const CONFIRM_LABEL = "Reset all settings?";

describe("Settings — Escape + nested-confirm ownership (BET-724 regression)", () => {
  let h: Harness | null = null;

  const stubApi = () =>
    installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
    });

  // Settings' own full-screen dialog lives in `container`; the nested
  // ConfirmModal renders through Modal's portal to document.body — so to see
  // BOTH (and count them), query document.body (the container is its child).
  const dialogs = (): HTMLElement[] =>
    [...document.body.querySelectorAll<HTMLElement>('[role="dialog"]')];

  const confirmDialog = (): HTMLElement | null =>
    h!.docQuery<HTMLElement>(`[role="dialog"][aria-label="${CONFIRM_LABEL}"]`);

  const clickResetConfirm = () => {
    const btn = [...h!.container.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "Reset all settings…",
    );
    expect(btn, "Reset all settings… trigger button").toBeTruthy();
    act(() => (btn as HTMLButtonElement).click());
  };

  // Let a Modal's exit animation (0.18s) run to completion and drain the
  // mock-api promise microtasks.
  const settle = async () => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    await h!.flush();
  };

  afterEach(() => {
    h?.unmount();
    h = null;
  });

  it("Escape with the confirm open closes only the confirm — Settings stays mounted, onClose not called", async () => {
    const closeCalls: number[] = [];
    stubApi();
    h = mount(<Settings onClose={() => closeCalls.push(1)} />);
    await h.flush();

    expect(dialogs().length).toBe(1);

    clickResetConfirm();
    await h.flush();

    // Confirm is now open: Settings dialog + nested confirm dialog.
    expect(dialogs().length).toBe(2);
    const confirm = confirmDialog();
    expect(confirm, "confirm dialog should be open").toBeTruthy();

    // Focus is trapped inside the confirm; press Escape on its first focusable
    // (Cancel) — the innermost open Modal owns Escape, so only it closes.
    const confirmBtn = confirm!.querySelector<HTMLElement>("button");
    expect(confirmBtn, "confirm has a focusable control").toBeTruthy();
    act(() => {
      confirmBtn!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await settle();

    // Confirm gone, Settings dialog still mounted, and onClose was NOT called.
    expect(confirmDialog()).toBeNull();
    expect(dialogs().length).toBe(1);
    expect(closeCalls.length).toBe(0);
  });

  it("Escape with no confirm open closes Settings (onClose called exactly once)", async () => {
    const closeCalls: number[] = [];
    stubApi();
    h = mount(<Settings onClose={() => closeCalls.push(1)} />);
    await h.flush();

    const search = h.container.querySelector<HTMLElement>(
      'input[placeholder="Find a setting…"]',
    );
    expect(search, "settings search field").toBeTruthy();

    act(() => {
      search!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await h.flush();

    expect(closeCalls.length).toBe(1);
  });

  it("Escape with focus fallen back to document.body still closes Settings (BET-1052)", async () => {
    const closeCalls: number[] = [];
    stubApi();
    h = mount(<Settings onClose={() => closeCalls.push(1)} />);
    await h.flush();

    // Focus frequently falls back to document.body after clicking a control
    // that unmounts or blurs itself. The old guard treated body as "outside
    // the dialog" and swallowed the Escape, so Settings never closed.
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await h.flush();

    expect(closeCalls.length).toBe(1);
  });

  it("Escape while a nested dialog is mounted does not close Settings (BET-1052)", async () => {
    const closeCalls: number[] = [];
    stubApi();
    h = mount(<Settings onClose={() => closeCalls.push(1)} />);
    await h.flush();

    clickResetConfirm();
    await h.flush();
    expect(confirmDialog(), "confirm dialog should be open").toBeTruthy();

    // Even with focus dropped to document.body, the still-mounted confirm owns
    // Escape — Settings must not close around it.
    act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    await settle();

    expect(closeCalls.length).toBe(0);
    expect(dialogs().length).toBe(2);
  });

  it("with the confirm open, Tab stays within the confirm (Settings' trap does not fight the nested Modal's)", async () => {
    stubApi();
    h = mount(<Settings onClose={() => {}} />);
    await h.flush();

    clickResetConfirm();
    await h.flush();

    const confirm = confirmDialog();
    expect(confirm, "confirm dialog should be open").toBeTruthy();
    const focusables = [
      ...confirm!.querySelectorAll<HTMLElement>("button"),
    ];
    expect(focusables.length).toBe(2); // Cancel + Reset

    // Tab off the LAST focusable in the confirm: the nested Modal's trap wraps
    // within the confirm, rather than Settings' outer trap claiming the Tab.
    const last = focusables[focusables.length - 1];
    last.focus();
    expect(document.activeElement).toBe(last);

    act(() => {
      last.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    // Wrapped to the confirm's first control (Cancel) — still inside it.
    expect(document.activeElement).toBe(focusables[0]);
    expect(confirm!.contains(document.activeElement)).toBe(true);
  });
});

// BET-1055: Undo has been removed from every toast. The forge disconnect toast
// (BET-942) is the last confirmation toast Settings keeps, and this test now
// pins the invariant that it carries NO action array — a toast with an action
// never auto-dismisses. The disconnect is one RPC call, and the connected row
// flips to not-connected.
describe("Settings — Forge Disconnect (BET-942)", () => {
  let h: Harness | null = null;

  const stubApi = (forgeDisconnectMock: () => void) =>
    installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      pluginsRegistry: () => Promise.resolve([]),
      launchersList: () => Promise.resolve([]),
      forgeStatus: () =>
        Promise.resolve({
          connected: true,
          login: "octocat",
          kind: "github",
          source: "cli",
          valid: null,
        }),
      forgeRulesList: () => Promise.resolve([]),
      forgeDisconnect: () => Promise.resolve({ ok: true }).then(forgeDisconnectMock),
    });

  afterEach(() => {
    h?.unmount();
    h = null;
    useStore.setState({ appToasts: [] });
  });

  it("clicking Disconnect calls forgeDisconnect once and the toast has no Undo action", async () => {
    const calls: string[] = [];
    const { api } = stubApi(() => {
      calls.push("disconnect");
    });
    h = mount(<Settings onClose={() => {}} initialSection="extensions" />);
    await h.flush();
    await h.flush();

    const disconnect = [...h.container.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "Disconnect",
    );
    expect(disconnect, "the Disconnect button on the connected row").toBeTruthy();
    act(() => (disconnect as HTMLButtonElement).click());
    await h.flush();

    expect(api.calls.forgeDisconnect ?? []).toHaveLength(1);
    expect(calls).toEqual(["disconnect"]);

    const toast = useStore
      .getState()
      .appToasts.find((t) => String(t.message).includes("Disconnected GitHub"));
    expect(toast, "the disconnect confirmation toast").toBeTruthy();
    expect(toast!.message).toContain(
      "Your gh CLI is untouched — Manta will ignore it until you reconnect.",
    );
    expect(toast!.actions, "no Undo action — reconnect only via device sign-in").toBeUndefined();
  });
});

// BET-1055: schema-driven settings toasts become error-only. A successful
// change (optimistic store → configUpdate → reconcile) raises NO toast; a
// failing configUpdate raises exactly one error toast carrying the disclosure.
describe("Settings — schema-driven toasts are error-only (BET-1055)", () => {
  let h: Harness | null = null;

  // "Auto-rename sessions" is a schema toggle (platform "both",
  // configKey "autoRenameSessions"), committed through applySetting →
  // configUpdate, and lives on the Sessions tab.
  const stubApi = (configUpdate?: () => Promise<unknown>) =>
    installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      launchersList: () => Promise.resolve([]),
      // configUpdate always resolves to the updated config object in prod; a
      // bare `undefined` made `next[key]` throw and trip the error path.
      configUpdate: configUpdate ?? (() => Promise.resolve({})),
    });

  const toggleAutoRename = () => {
    clickCheckbox(h!, "Auto-rename sessions");
  };

  afterEach(() => {
    h?.unmount();
    h = null;
    useStore.setState({ appToasts: [] });
  });

  it("no toast when a schema-driven change succeeds", async () => {
    const { api } = stubApi();
    h = mount(<Settings onClose={() => {}} initialSection="sessions" />);
    await h.flush();

    toggleAutoRename();
    await h.flush();

    expect(api.calls.configUpdate ?? []).toHaveLength(1);
    expect(useStore.getState().appToasts).toHaveLength(0);
  });

  it("the Sessions tab carries the Agents autonomy card when the box has the channels", async () => {
    const { api } = installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      launchersList: () => Promise.resolve([]),
      configUpdate: () => Promise.resolve({}),
      agentsAutonomyGet: () => Promise.resolve({ mode: "balanced", overrides: {}, effective: { edit_code: "auto", handoff: "auto", merge: "ask", deploy: "ask", publish: "ask", send_external: "ask", delete_data: "ask", spend: "ask", settings: "ask", agent_change: "ask", learn_preference: "tell" } }),
    });
    h = mount(<Settings onClose={() => {}} initialSection="sessions" />);
    await h.flush();
    expect(h.container.querySelector('[data-testid="autonomy-card"]')).toBeTruthy();
    expect(api.calls.agentsAutonomyGet ?? []).toHaveLength(1);
  });

  it("exactly one error toast with the disclosure when configUpdate fails", async () => {
    const { api } = stubApi(() => Promise.reject(new Error("boom")));
    h = mount(<Settings onClose={() => {}} initialSection="sessions" />);
    await h.flush();

    toggleAutoRename();
    await h.flush();

    const toasts = useStore.getState().appToasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].id).toMatch(/^err-/);
    const disclosure = renderToStaticMarkup(
      toasts[0].message as unknown as Parameters<typeof renderToStaticMarkup>[0],
    );
    expect(disclosure).toContain("set auto-rename sessions.");
    expect(api.calls.configUpdate ?? []).toHaveLength(1);
  });
});

// BET-1455 — Settings > General > Backup, the one user-facing affordance for
// topology restore (the server side shipped in BET-1452/1453). Pins the four
// preview states and the "never a dead control" rule: hidden when there is no
// backup, disabled-with-title when nothing is restorable, enabled + loading
// when it is, and both toast branches on completion.
describe("Settings — Backup section (BET-1455)", () => {
  let h: Harness | null = null;

  const previewStub = (response: unknown) => {
    let current = response;
    const { api } = installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      tmuxRestorePreview: () => Promise.resolve(current),
      tmuxRestoreTopology: () => Promise.resolve({ ok: true, created: 2, failed: 0, message: "Restored 2 windows." }),
    });
    return {
      api,
      setPreview: (next: unknown) => { current = next; },
    };
  };

  const restoreButton = (): HTMLButtonElement | undefined =>
    [...h!.container.querySelectorAll("button")].find(
      (b) => (b.textContent ?? "").trim() === "Restore windows",
    ) as HTMLButtonElement | undefined;

  const generalText = (): string => (h!.container.querySelector('[role="tabpanel"]')?.textContent ?? "");

  afterEach(() => {
    h?.unmount();
    h = null;
    useStore.setState({ appToasts: [] });
  });

  it("state 1 — available:false shows the no-backup copy and NO button (not a disabled dead control)", async () => {
    previewStub({ available: false, capturedAt: null, ops: [], skipped: [], restorable: 0 });
    h = mount(<Settings onClose={() => {}} />);
    await h.flush();
    await h.flush();

    expect(generalText()).toContain("No backup yet. Manta saves your window layout automatically as you work.");
    expect(restoreButton(), "Restore windows must not render without a backup").toBeUndefined();
  });

  it("state 3 — restorable>0 shows the timestamp census line and an enabled button", async () => {
    const capturedAt = Date.parse("2026-08-30T20:00:00Z");
    previewStub({
      available: true,
      capturedAt,
      ops: [
        { kind: "create-session", tmuxSession: "proj-a", mantaOwned: true, index: 0, name: "w0", opencodeSessionId: "oc-1", cwd: "/tmp/a", worktreePath: null },
        { kind: "create-window", tmuxSession: "proj-a", mantaOwned: true, index: 2, name: "w2", opencodeSessionId: "oc-2", cwd: "/tmp/a", worktreePath: null },
        { kind: "create-window", tmuxSession: "proj-b", mantaOwned: true, index: 1, name: "w1", opencodeSessionId: "oc-3", cwd: "/tmp/b", worktreePath: null },
      ],
      skipped: [
        { tmuxSession: "proj-b", index: 3, name: "w3", opencodeSessionId: "oc-4", reason: "index-occupied" },
      ],
      restorable: 3,
    });
    h = mount(<Settings onClose={() => {}} />);
    await h.flush();
    await h.flush();

    const text = generalText();
    expect(text).toContain("Manta saves your chat window layout");
    expect(text).toContain("3 window(s) can be restored.");
    // W/P census derives from the ONE preview response: ops+skipped = 4 windows
    // across the 2 distinct tmux sessions.
    expect(text).toContain("4 windows across 2 projects");
    const btn = restoreButton();
    expect(btn, "Restore windows button").toBeTruthy();
    expect(btn!.disabled, "enabled when something is restorable").toBe(false);
    expect(btn!.getAttribute("title")).toBeNull();
  });

  it("state 2 — restorable===0 renders the button disabled with the nothing-to-restore title", async () => {
    previewStub({
      available: true,
      capturedAt: Date.parse("2026-08-30T20:00:00Z"),
      ops: [],
      skipped: [
        { tmuxSession: "proj-a", index: 0, name: "w0", opencodeSessionId: "oc-1", reason: "already-restored" },
      ],
      restorable: 0,
    });
    h = mount(<Settings onClose={() => {}} />);
    await h.flush();
    await h.flush();

    expect(generalText()).toContain("Every saved window is already open.");
    const btn = restoreButton();
    expect(btn, "button still renders (never a hidden no-op)").toBeTruthy();
    expect(btn!.disabled, "disabled when nothing is restorable").toBe(true);
    expect(btn!.getAttribute("title")).toBe("Nothing to restore — every saved window is already open.");
  });

  it("restore reports success via the server's describeRestore copy, then re-previews in place", async () => {
    const capturedAt = Date.parse("2026-08-30T20:00:00Z");
    const { api, setPreview } = previewStub({
      available: true,
      capturedAt,
      ops: [
        { kind: "create-window", tmuxSession: "proj-a", mantaOwned: true, index: 1, name: "w1", opencodeSessionId: "oc-1", cwd: "/tmp/a", worktreePath: null },
      ],
      skipped: [],
      restorable: 1,
    });
    h = mount(<Settings onClose={() => {}} />);
    await h.flush();
    await h.flush();
    expect((api.calls.tmuxRestorePreview ?? []).length, "one preview on entering General").toBe(1);

    // By the time the post-restore re-preview runs, the restored windows are
    // live — the stub models that world so the in-place flip is observable.
    setPreview({
      available: true,
      capturedAt,
      ops: [],
      skipped: [
        { tmuxSession: "proj-a", index: 1, name: "w1", opencodeSessionId: "oc-1", reason: "already-restored" },
      ],
      restorable: 0,
    });
    act(() => restoreButton()!.click());
    await h.flush();
    await h.flush();

    expect(api.calls.tmuxRestoreTopology ?? []).toHaveLength(1);
    const toast = useStore.getState().appToasts.find((t) => String(t.id).startsWith("restore-"));
    expect(toast, "success toast").toBeTruthy();
    expect(String(toast!.message)).toContain("Restored 2 windows.");

    // The section re-previewed AFTER the restore (2nd call) and flipped to the
    // nothing-to-restore state in place — the server plan is now empty.
    expect((api.calls.tmuxRestorePreview ?? []).length, "preview re-run after restore").toBe(2);
    expect(generalText()).toContain("Every saved window is already open.");
  });

  it("restore reports failure through the error disclosure when the call throws or returns ok:false", async () => {
    const capturedAt = Date.parse("2026-08-30T20:00:00Z");
    const preview = {
      available: true as const,
      capturedAt,
      ops: [
        { kind: "create-window" as const, tmuxSession: "proj-a", mantaOwned: true, index: 1, name: "w1", opencodeSessionId: "oc-1", cwd: "/tmp/a", worktreePath: null },
      ],
      skipped: [],
      restorable: 1,
    };
    installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      tmuxRestorePreview: () => Promise.resolve(preview),
      tmuxRestoreTopology: () => Promise.reject(new Error("tmux exploded")),
    });
    h = mount(<Settings onClose={() => {}} />);
    await h.flush();
    await h.flush();

    act(() => restoreButton()!.click());
    await h.flush();
    await h.flush();

    const toast = useStore.getState().appToasts.find((t) => String(t.id).startsWith("err-restore-"));
    expect(toast, "error toast").toBeTruthy();
    const disclosure = renderToStaticMarkup(
      toast!.message as unknown as Parameters<typeof renderToStaticMarkup>[0],
    );
    // renderToStaticMarkup HTML-escapes the apostrophe in the headline.
    expect(disclosure).toContain("restore your windows.");
    expect(disclosure).toContain("tmux exploded");
  });
});

// In-flight (state 4) + the server-said-no branch: the button goes
// loading+disabled while the restore is awaited, and an `ok:false` RESULT
// (not a throw) still routes through the error disclosure.
describe("Settings — Backup restore in-flight + ok:false (BET-1455)", () => {
  let h: Harness | null = null;

  const preview = {
    available: true as const,
    capturedAt: Date.parse("2026-08-30T20:00:00Z"),
    ops: [
      { kind: "create-window" as const, tmuxSession: "proj-a", mantaOwned: true, index: 1, name: "w1", opencodeSessionId: "oc-1", cwd: "/tmp/a", worktreePath: null },
    ],
    skipped: [],
    restorable: 1,
  };

  afterEach(() => {
    h?.unmount();
    h = null;
    useStore.setState({ appToasts: [] });
  });

  async function openSettings(tmuxRestoreTopology: () => Promise<unknown>) {
    installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      tmuxRestorePreview: () => Promise.resolve(preview),
      tmuxRestoreTopology,
    });
    h = mount(<Settings onClose={() => {}} />);
    await h!.flush();
    await h!.flush();
  }

  const restoreBtn = () =>
    [...h!.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Restore windows") as HTMLButtonElement;

  it("while the restore is in flight the button renders loading and disabled", async () => {
    let resolveRestore: (v: unknown) => void = () => {};
    await openSettings(() => new Promise((res) => { resolveRestore = res; }));

    act(() => restoreBtn().click());
    await h!.flush();

    const inFlight = restoreBtn();
    expect(inFlight.disabled, "disabled while in flight").toBe(true);
    expect(inFlight.getAttribute("aria-busy"), "the primitive's loading state").toBe("true");

    act(() => resolveRestore({ ok: true, created: 1, failed: 0, message: "Restored 1 window." }));
    await h!.flush();
    await h!.flush();
  });

  it("an ok:false result pushes the error disclosure with the server's error string", async () => {
    await openSettings(() => Promise.resolve({ ok: false, error: "No saved window layout to restore from.", created: 0, failed: 0 }));

    act(() => restoreBtn().click());
    await h!.flush();
    await h!.flush();

    const toast = useStore.getState().appToasts.find((t) => String(t.id).startsWith("err-restore-"));
    expect(toast, "error toast for ok:false").toBeTruthy();
    const disclosure = renderToStaticMarkup(
      toast!.message as unknown as Parameters<typeof renderToStaticMarkup>[0],
    );
    expect(disclosure).toContain("restore your windows.");
    expect(disclosure).toContain("No saved window layout to restore from.");
  });
});

// Background work budget: the card has its own Settings section, and a "Background work settings" link anywhere (here, Knowledge's) lands on it.
describe("Settings — background work budget card", () => {
  let h: Harness | null = null;

  const stubApi = () =>
    installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      launchersList: () => Promise.resolve([]),
      backgroundStatus: () =>
        Promise.resolve({
          level: "normal",
          runWhenBusy: false,
          dailyCapUsd: 5,
          payg: { providers: [], usdToday: 0, usdMonth: 0 },
          plans: [{ adapter: "claude", fallback: false, windows: [], paused: null }],
          waitingBatch: [],
          byWork: [],
        }),
      knowledgeSettingsGet: () =>
        Promise.resolve({ enabled: true, repoRules: "box-only", sharing: "share-and-read", projects: [] }),
      knowledgeChanges: () => Promise.resolve({ items: [], nextCursor: null }),
    });

  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const tab = (id: string) => h!.container.querySelector<HTMLButtonElement>(`#tab-${id}`);
  const searchQuota = async () => {
    const search = h!.container.querySelector<HTMLInputElement>('input[placeholder="Find a setting…"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "quota");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await h!.flush();
  };
  const openHit = () => [...h!.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Open Background work") as HTMLButtonElement;

  it("is mounted in its own Background work section, right after Models, and not in Models", async () => {
    stubApi();
    h = mount(<Settings onClose={() => {}} initialSection="background" />);
    await h.flush();
    await h.flush();
    expect(h.container.querySelector('[data-testid="background-work-card"]')).toBeTruthy();
    expect(tab("background")!.textContent).toBe("Background work");
    expect(tab("background")!.getAttribute("aria-selected")).toBe("true");
    const tabs = [...h.container.querySelectorAll('[role="tab"]')].map((t) => t.id);
    expect(tabs[tabs.indexOf("tab-models") + 1]).toBe("tab-background");
    act(() => tab("models")!.click());
    await h.flush();
    expect(h.container.querySelector('[data-testid="background-work-card"]')).toBeNull();
  });

  it("search finds the section, and its hit opens it", async () => {
    stubApi();
    h = mount(<Settings onClose={() => {}} />);
    await h.flush();
    await searchQuota();
    expect(h.container.textContent).toContain("Background work — plans and API-key limit");
    const open = openHit();
    expect(open, "the search hit's Open button").toBeTruthy();
    act(() => open.click());
    await h.flush();
    await h.flush();
    expect(tab("background")!.getAttribute("aria-selected")).toBe("true");
    expect(h.container.querySelector('[data-testid="background-work-card"]')).toBeTruthy();
    expect(document.activeElement?.textContent, "the card's heading is focused, like the other links to it").toBe("Background work");
  });

  it("search hit: with the section prop already 'background' (App's state unchanged) and the user on another tab, the hit still switches to it", async () => {
    stubApi();
    h = mount(<Settings onClose={() => {}} initialSection="background" />);
    await h.flush();
    await h.flush();
    act(() => tab("models")!.click());
    await h.flush();
    expect(tab("background")!.getAttribute("aria-selected")).toBe("false");
    await searchQuota();
    const open = openHit();
    act(() => open.click());
    await h.flush();
    await h.flush();
    expect(tab("background")!.getAttribute("aria-selected")).toBe("true");
    expect(h.container.querySelector('[data-testid="background-work-card"]')).toBeTruthy();
  });

  it("Knowledge's Background work settings link switches the open Settings to its section, at the card", async () => {
    stubApi();
    h = mount(<Settings onClose={() => {}} initialSection="knowledge" />);
    await h.flush();
    await h.flush();
    expect(h.container.querySelector('[data-testid="background-work-card"]')).toBeNull();
    const change = [...h.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Background work settings") as HTMLButtonElement;
    expect(change, "the Background work settings link in the Knowledge card").toBeTruthy();
    act(() => change.click());
    await h.flush();
    await h.flush();
    expect(h.container.querySelector('[data-testid="background-work-card"]')).toBeTruthy();
    expect(document.activeElement?.textContent).toBe("Background work");
  });
});

// "Suggest agents for repeated work" (docs/screens/research/decisions.md §17; spec 2026-11-28-research-layer.md AC-4.6): a Sessions toggle, on by
// default, saved through the generic config path.
describe("Settings — Suggest agents for repeated work (Sessions)", () => {
  let h: Harness | null = null;
  const stub = (cfg: Record<string, unknown> = {}) =>
    installMockApi({
      configGet: () => Promise.resolve(cfg),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      launchersList: () => Promise.resolve([]),
      configUpdate: (patch: Record<string, unknown>) => Promise.resolve({ ...cfg, ...patch }),
    });
  afterEach(() => {
    h?.unmount();
    h = null;
    useStore.setState({ appToasts: [], agentSuggestions: true });
  });
  const box = () => h!.container.querySelector<HTMLInputElement>('input[aria-label="Suggest agents for repeated work"]');

  it("is on by default, in the Sessions tab, with the design's help text", async () => {
    stub();
    h = mount(<Settings onClose={() => {}} initialSection="sessions" />);
    await h.flush();
    expect(box()).not.toBeNull();
    expect(box()!.checked).toBe(true);
    expect(h.text()).toContain("When you ask Manta for the same kind of work 3 times, it offers once to make a dedicated agent or a skill for it.");
    expect(h.text()).toContain("Turning this off keeps counting");
  });

  it("turning it off saves agentSuggestions:false and the box's answer is what stays", async () => {
    const { api } = stub();
    h = mount(<Settings onClose={() => {}} initialSection="sessions" />);
    await h.flush();
    clickCheckbox(h, "Suggest agents for repeated work");
    await h.flush();
    expect(api.calls.configUpdate).toEqual([[{ agentSuggestions: false }]]);
    expect(useStore.getState().agentSuggestions).toBe(false);
    expect(box()!.checked).toBe(false);
  });

  it("a stored false reads as off", async () => {
    stub({ agentSuggestions: false });
    useStore.setState({ agentSuggestions: false });
    h = mount(<Settings onClose={() => {}} initialSection="sessions" />);
    await h.flush();
    expect(box()!.checked).toBe(false);
  });

  it("a refused save puts it back and says so", async () => {
    installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      launchersList: () => Promise.resolve([]),
      configUpdate: () => Promise.reject(new Error("boom")),
    });
    h = mount(<Settings onClose={() => {}} initialSection="sessions" />);
    await h.flush();
    clickCheckbox(h, "Suggest agents for repeated work");
    await h.flush();
    expect(box()!.checked).toBe(true);
    expect(useStore.getState().appToasts.length).toBe(1);
  });
});

// Settings → Research sources (docs/superpowers/specs/2026-11-28-research-layer.md US1): its own section right after Knowledge; search finds it;
// "Add it in Secrets" lands on Secrets with the add form on that name.
describe("Settings — Research sources section", () => {
  let h: Harness | null = null;
  const stub = () =>
    installMockApi({
      configGet: () => Promise.resolve({}),
      getClientVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      getServerVersion: () => Promise.resolve({ version: "0.0.0-test" }),
      launchersList: () => Promise.resolve([]),
      researchSourcesList: () =>
        Promise.resolve({
          sources: [
            { id: "bookface", builtin: false, enabled: true, private: true, name: "Bookface (YC) search", description: "YC forum.", kind: "command", command: ["/bin/yc", "search", "{query}"], env: { YC_TOKEN: "{secret:YC_TOKEN}" }, secretRefs: ["YC_TOKEN"], missingSecrets: ["YC_TOKEN"], addedBy: "user" },
            { id: "web", builtin: true, enabled: true, private: false, name: "Web search", description: "Anything.", kind: "builtin", secretRefs: [], missingSecrets: [], addedBy: "builtin" },
          ],
          notices: [],
        }),
      secretsList: () => Promise.resolve([]),
      secretsSessionInfo: () => Promise.resolve({}),
    });
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const tab = (id: string) => h!.container.querySelector<HTMLButtonElement>(`#tab-${id}`);

  it("is its own section right after Knowledge and renders the card", async () => {
    stub();
    h = mount(<Settings onClose={() => {}} initialSection="research" />);
    await h.flush();
    await h.flush();
    const tabs = [...h.container.querySelectorAll('[role="tab"]')].map((t) => t.id);
    expect(tabs[tabs.indexOf("tab-knowledge") + 1]).toBe("tab-research");
    expect(tab("research")!.textContent).toBe("Research sources");
    expect(tab("research")!.getAttribute("aria-selected")).toBe("true");
    expect(h.container.querySelectorAll('[data-testid="research-source"]').length).toBe(2);
  });

  it("is wide like Secrets (not capped at the reading measure)", async () => {
    stub();
    h = mount(<Settings onClose={() => {}} initialSection="research" />);
    await h.flush();
    expect(h.container.querySelector("#panel-research")!.className).toContain("max-w-[1100px]");
  });

  it("search finds it by what is in it, and its hit opens the section", async () => {
    stub();
    h = mount(<Settings onClose={() => {}} />);
    await h.flush();
    const search = h.container.querySelector<HTMLInputElement>('input[placeholder="Find a setting…"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "bookface");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await h.flush();
    expect(h.text()).toContain("Research sources");
    const open = [...h.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Open Research sources") as HTMLButtonElement;
    expect(open, "the search hit's Open button").toBeTruthy();
    act(() => open.click());
    await h.flush();
    await h.flush();
    expect(tab("research")!.getAttribute("aria-selected")).toBe("true");
    expect(h.container.querySelectorAll('[data-testid="research-source"]').length).toBe(2);
  });

  it("Add it in Secrets lands on Secrets with the add form open on that name", async () => {
    stub();
    h = mount(<Settings onClose={() => {}} initialSection="research" />);
    await h.flush();
    await h.flush();
    const link = [...h.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Add it in Secrets") as HTMLButtonElement;
    expect(link, "the missing-secret link on the Bookface row").toBeTruthy();
    act(() => link.click());
    await h.flush();
    await h.flush();
    expect(tab("secrets")!.getAttribute("aria-selected")).toBe("true");
    const name = document.body.querySelector<HTMLInputElement>("#add-secret-key");
    expect(name, "the Add secret form").toBeTruthy();
    expect(name!.value).toBe("YC_TOKEN");
  });

  it("opening Secrets by hand afterwards does not reopen the form", async () => {
    stub();
    h = mount(<Settings onClose={() => {}} initialSection="research" />);
    await h.flush();
    await h.flush();
    act(() => ([...h!.container.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "Add it in Secrets") as HTMLButtonElement).click());
    await h.flush();
    await h.flush();
    act(() => document.body.querySelector<HTMLButtonElement>('[aria-label="Add secret"] button, button[aria-label="Close"]')?.click());
    act(() => tab("research")!.click());
    await h.flush();
    act(() => tab("secrets")!.click());
    await h.flush();
    expect(document.body.querySelector("#add-secret-key")).toBeNull();
  });
});
