// @vitest-environment jsdom
//
// Destinations the chat error bar's Reconnect button lands on, in Settings →
// Accounts, for a provider with NO seat panel:
//   - Kimi (API key): Disconnect → Connect → paste a replacement key → saved.
//   - an externally managed Claude row: no Connect exists, so the row says what
//     to do instead of silently offering nothing.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act } from "react";
import { installCanvasStub, mount, installMockApi, resetStore, buttonByText, type Harness } from "./testHarness";
import { invalidateCachedResource } from "./useCachedResource";

installCanvasStub();
const { AccountsCard } = await import("./AccountsCard");

let h: Harness | null = null;
beforeEach(() => {
  invalidateCachedResource("accounts");
});
afterEach(() => {
  h?.unmount();
  h = null;
  vi.restoreAllMocks();
});

const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
  await h!.flush();
};

type AuthReq = { action: string; id?: string; key?: string };

async function mountCard(
  statuses: () => Record<string, unknown>[],
  onAuth?: (req: AuthReq) => unknown,
  api: Record<string, unknown> = {},
) {
  const providerAuth = vi.fn((req: AuthReq) => {
    if (req.action === "status") return Promise.resolve({ action: "status" as const, providers: statuses() });
    return Promise.resolve(onAuth?.(req) ?? { action: req.action, ok: true });
  });
  installMockApi({
    opencodeProviderAuth: providerAuth,
    opencodeGetProviders: () => Promise.resolve([]),
    accountHealth: () => Promise.resolve({ providers: {}, endpoints: {} }),
    configGet: () => Promise.resolve({}),
    accountsList: () => Promise.resolve({ providers: [] }),
    usageList: () => Promise.resolve([]),
    ...api,
  });
  resetStore({ accounts: [], usage: [], appToasts: [] } as never);
  h = mount(<AccountsCard />);
  await h.flush();
  return providerAuth;
}

const kimi = (connected: boolean, id = "kimi-code-plan-cn", label = "Kimi (kimi.com)") => ({ id, label, plan: "", console: "https://kimi.example/keys", docs: "", connected });

describe("Accounts → Kimi recovery (Disconnect, then Connect with a replacement key)", () => {
  it("connected row offers Disconnect (not Connect); confirming disconnects and the row then offers Connect", async () => {
    let connected = true;
    const auth = await mountCard(
      () => [kimi(connected)],
      (req) => {
        if (req.action === "disconnect") connected = false;
        return undefined;
      },
    );
    expect(buttonByText(h!, "Connect")).toBeNull();
    await click(buttonByText(h!, "Disconnect"));
    await click(buttonByText(h!, "Disconnect")); // the inline confirm
    expect(auth.mock.calls.map((c) => c[0].action)).toContain("disconnect");
    expect(auth.mock.calls.find((c) => c[0].action === "disconnect")![0].id).toBe("kimi-code-plan-cn");
    expect(buttonByText(h!, "Connect")).toBeTruthy();
  });

  it("says on the row that Disconnect then Connect with a new key is the way back", async () => {
    await mountCard(() => [kimi(true)]);
    expect(h!.container.querySelector('[data-testid="key-reconnect-hint-kimi-code-plan-cn"]')?.textContent).toContain(
      "Disconnect and Connect again with a new key",
    );
  });

  it("the global Kimi row gets the same hint and disconnects under its own id", async () => {
    const auth = await mountCard(() => [kimi(true, "kimi-code-plan-global", "Kimi (kimi.ai)")]);
    expect(h!.container.querySelector('[data-testid="key-reconnect-hint-kimi-code-plan-global"]')).toBeTruthy();
    await click(buttonByText(h!, "Disconnect"));
    await click(buttonByText(h!, "Disconnect"));
    expect(auth.mock.calls.find((c) => c[0].action === "disconnect")![0].id).toBe("kimi-code-plan-global");
  });

  it("the key hint is Kimi-only (not on a plain connected Claude row) and not shown once disconnected", async () => {
    await mountCard(() => [{ ...kimi(false) }, { id: "anthropic", label: "Claude", plan: "", console: null, docs: "", connected: true }]);
    expect(h!.container.querySelector('[data-testid^="key-reconnect-hint-"]')).toBeNull();
  });

  it("Connect opens the API-key form and Save sends the replacement key", async () => {
    const auth = await mountCard(
      () => [kimi(false)],
      (req) => (req.action === "start" ? { action: "start", shape: "api-key" } : undefined),
    );
    await click(buttonByText(h!, "Connect"));
    const input = h!.container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "sk-new");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttonByText(h!, "Save"));
    const keyCall = auth.mock.calls.find((c) => c[0].action === "key");
    expect(keyCall?.[0]).toEqual({ action: "key", id: "kimi-code-plan-cn", key: "sk-new" });
  });
});

const go = (connected: boolean) => ({
  id: "opencode-go",
  label: "OpenCode Go",
  plan: "Go / Go Plus / Go Teams",
  console: "https://opencode.ai/console",
  docs: "https://opencode.ai/docs/go",
  connected,
});

describe("Accounts → OpenCode Go (a key-only row like Kimi)", () => {
  it("a Go row names the plan and offers Connect; Connect opens the key form with a Get a key link to the Console, and Save sends the key", async () => {
    const auth = await mountCard(
      () => [kimi(false), go(false)],
      (req) => (req.action === "start" ? { action: "start", shape: "api-key" } : undefined),
    );
    expect(h!.container.textContent).toContain("OpenCode Go");
    expect(h!.container.textContent).toContain("Go / Go Plus / Go Teams");
    const connectButtons = Array.from(h!.container.querySelectorAll("button")).filter((b) => b.textContent?.trim() === "Connect");
    expect(connectButtons).toHaveLength(2); // Kimi's row, then Go's
    await click(connectButtons[1]);
    expect(auth.mock.calls.find((c) => c[0].action === "start")![0].id).toBe("opencode-go");
    const link = Array.from(h!.container.querySelectorAll("a")).find((a) => a.textContent === "Get a key");
    expect(link?.getAttribute("href")).toBe("https://opencode.ai/console");
    const input = h!.container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "oc_sk_fake");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttonByText(h!, "Save"));
    expect(auth.mock.calls.find((c) => c[0].action === "key")?.[0]).toEqual({ action: "key", id: "opencode-go", key: "oc_sk_fake" });
  });

  it("a connected Go row says Disconnect then Connect with a new key is the way back", async () => {
    await mountCard(() => [go(true)]);
    expect(h!.container.querySelector('[data-testid="key-reconnect-hint-opencode-go"]')?.textContent).toContain(
      "Disconnect and Connect again with a new key",
    );
  });
});

// The live box answers `accounts:list` (the seat read) in 10–26 s under load. A key-only row has no seats, so its
// Connect must open the key form at once instead of waiting for that read — a click that shows nothing for 20 s reads as
// "the button does nothing" (Kimi and OpenCode Go alike).
describe("Accounts → a key-only row's Connect while the box is slow to answer the seat read", () => {
  it.each([
    ["Kimi (kimi.com)", kimi(false), "kimi-code-plan-cn", "https://kimi.example/keys"],
    ["Kimi (kimi.ai)", kimi(false, "kimi-code-plan-global", "Kimi (kimi.ai)"), "kimi-code-plan-global", "https://kimi.example/keys"],
    ["OpenCode Go", go(false), "opencode-go", "https://opencode.ai/console"],
  ])("%s: Connect opens the key form and its Get a key link at once", async (_name, row, id, consoleUrl) => {
    const auth = await mountCard(
      () => [row],
      (req) => (req.action === "start" ? { action: "start", shape: "api-key" } : undefined),
      { accountsList: () => new Promise(() => {}) },
    );
    await click(buttonByText(h!, "Connect"));
    expect(auth.mock.calls.find((c) => c[0].action === "start")![0].id).toBe(id);
    expect(h!.container.querySelector('input[type="password"]')).toBeTruthy();
    const link = Array.from(h!.container.querySelectorAll("a")).find((a) => a.textContent === "Get a key") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(consoleUrl);
    expect(link.getAttribute("target")).toBe("_blank");
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => {
      link.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(false); // nothing swallows the click: the browser/Electron opens the Console
    expect(h!.container.querySelector('input[type="password"]')).toBeTruthy(); // and the form stays open
  });
});

describe("Accounts → externally managed Claude row without a seat view", () => {
  const managed = {
    id: "anthropic",
    label: "Claude",
    plan: "Max 20x",
    console: null,
    docs: "",
    connected: true,
    managedExternally: true,
    managedBy: "the Claude CLI on this box",
  };

  it("shows what to do (run claude auth login on the box) and offers no Connect", async () => {
    await mountCard(() => [managed]);
    const hint = h!.container.querySelector('[data-testid="external-signin-hint-anthropic"]');
    expect(hint?.textContent).toContain("Signed in with the Claude CLI on this box");
    expect(hint?.textContent).toContain("claude auth login");
    expect(hint?.textContent).toContain("same account");
    expect(hint?.textContent).not.toContain("`");
    expect(buttonByText(h!, "Connect")).toBeNull();
  });

  it("a plain (not externally managed) connected row shows no such hint", async () => {
    await mountCard(() => [{ ...managed, managedExternally: false, managedBy: null }]);
    expect(h!.container.querySelector('[data-testid="external-signin-hint-anthropic"]')).toBeNull();
  });
});
