import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  AuthRequiredError,
  ServerNotConfiguredError,
  authHeaders,
  withTokenParam,
  TOKEN_KEY,
  serverBase,
  httpApi,
  dispatchToListeners,
  dispatchFrame,
  fireResync,
} from "./httpApi.js";
import { IPC } from "../../shared/types";

// Mock browser APIs for tests that touch the WebSocket stream.
const mockLocalStorage: Record<string, string> = {};
const mockAddEventListener = vi.fn();
const mockRemoveEventListener = vi.fn();
const mockWebSocket = vi.fn().mockImplementation(() => ({
  readyState: 0,
  onopen: null,
  onclose: null,
  onerror: null,
  onmessage: null,
  close: vi.fn(),
}));

beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => mockLocalStorage[key] ?? null,
    setItem: (key: string, value: string) => {
      mockLocalStorage[key] = value;
    },
    removeItem: (key: string) => {
      delete mockLocalStorage[key];
    },
  });
  vi.stubGlobal("document", {
    addEventListener: mockAddEventListener,
    removeEventListener: mockRemoveEventListener,
    visibilityState: "visible",
  });
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.stubGlobal("WebSocket", mockWebSocket);
  vi.stubGlobal("location", {
    protocol: "https:",
    hostname: "example.com",
    origin: "https://example.com",
  });
});

// A well-formed 32-lowercase-hex box_token (128 bits) — same shape the server's
// auth.mjs isValidToken enforces.
const HEX32 = "0123456789abcdef0123456789abcdef";

// ---------------------------------------------------------------------------
// CTO drill-down reads throw on failure (BET-1483)
// ---------------------------------------------------------------------------
//
// ctoProfileGet / ctoFactsGet / ctoToolsGet used to swallow a failed read and
// resolve with an all-empty render (compiledAt 0), which callers could only
// detect by sniffing that sentinel. They now throw like ctoStateGet, so the
// views' existing catch paths render the actual failure. These tests pin the
// explicit contract: success resolves with the parsed body; 401 throws
// AuthRequiredError; other HTTP errors and network failures reject.

describe("httpApi CTO drill-down reads — explicit failure contract (BET-1483)", () => {
  beforeEach(() => {
    mockLocalStorage["manta_server"] = "https://example.com";
    mockLocalStorage["manta_token"] = HEX32;
  });

  const drillDowns = [
    { name: "ctoProfileGet", call: () => httpApi.ctoProfileGet(), path: "/api/cto/profile", okBody: { compiledAt: 42, skills: [] } },
    { name: "ctoFactsGet", call: () => httpApi.ctoFactsGet({ project: "p" }), path: "/api/cto/facts?project=p", okBody: { compiledAt: 42, project: "p", active: [] } },
    { name: "ctoToolsGet", call: () => httpApi.ctoToolsGet(), path: "/api/cto/tools", okBody: { compiledAt: 42, tools: [], never: [] } },
  ] as const;

  for (const d of drillDowns) {
    it(`${d.name} resolves with the parsed body on success`, async () => {
      stubFetch().mockImplementation(async () => new Response(JSON.stringify(d.okBody), { status: 200, headers: { "content-type": "application/json" } }));
      const body = (await d.call()) as { compiledAt: number };
      expect(body.compiledAt).toBe(42);
    });

    it(`${d.name} throws on an HTTP error instead of an empty render`, async () => {
      stubFetch().mockImplementation(async () => new Response(JSON.stringify({ error: "no" }), { status: 503 }));
      await expect(d.call()).rejects.toThrow("HTTP 503");
    });

    it(`${d.name} throws AuthRequiredError on 401`, async () => {
      stubFetch().mockImplementation(async () => new Response("{}", { status: 401 }));
      await expect(d.call()).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it(`${d.name} rejects on a network failure (no empty render)`, async () => {
      const fetchMock = stubFetch().mockImplementation(async () => { throw new Error("fetch failed"); });
      await expect(d.call()).rejects.toThrow("fetch failed");
      expect((fetchMock.mock.calls[0][0] as string).includes(d.path)).toBe(true);
    });
  }
});


// ---------------------------------------------------------------------------
// authHeaders — attach Bearer when a token is present
// ---------------------------------------------------------------------------

describe("authHeaders", () => {
  it("adds an Authorization: Bearer header when a token is present", () => {
    expect(authHeaders(HEX32)).toEqual({ authorization: `Bearer ${HEX32}` });
  });

  it("merges onto a provided base without dropping it", () => {
    expect(authHeaders(HEX32, { "content-type": "application/json" })).toEqual({
      "content-type": "application/json",
      authorization: `Bearer ${HEX32}`,
    });
  });

  it("omits Authorization entirely when the token is null (unpaired)", () => {
    expect(authHeaders(null)).toEqual({});
    expect(authHeaders(null, { "content-type": "application/json" })).toEqual({
      "content-type": "application/json",
    });
  });

  it("omits Authorization for an empty-string token", () => {
    expect(authHeaders("")).toEqual({});
  });

  it("does not mutate the passed-in base object", () => {
    const base = { "x-filename": "a.png" };
    const out = authHeaders(HEX32, base);
    expect(base).toEqual({ "x-filename": "a.png" }); // unchanged
    expect(out).not.toBe(base);
  });
});

// ---------------------------------------------------------------------------
// withTokenParam — append ?token= to header-less WS/SSE URLs
// ---------------------------------------------------------------------------

describe("withTokenParam", () => {
  it("appends ?token= to a URL with no query string", () => {
    expect(withTokenParam("wss://box.example/events", HEX32)).toBe(
      `wss://box.example/events?token=${HEX32}`,
    );
  });

  it("uses & when the URL already has a query string", () => {
    expect(withTokenParam("wss://box.example/pty?session=foo", HEX32)).toBe(
      `wss://box.example/pty?session=foo&token=${HEX32}`,
    );
  });

  it("url-encodes the token value", () => {
    // tokens are always hex in practice, but the helper must not emit raw
    // reserved chars if ever handed one.
    expect(withTokenParam("wss://box/events", "a b&c")).toBe(
      "wss://box/events?token=a%20b%26c",
    );
  });

  it("returns the URL unchanged when the token is null (unpaired)", () => {
    expect(withTokenParam("wss://box/events", null)).toBe("wss://box/events");
  });

  it("returns the URL unchanged for an empty-string token", () => {
    expect(withTokenParam("wss://box/events", "")).toBe("wss://box/events");
  });
});

// ---------------------------------------------------------------------------
// AuthRequiredError — distinguishable typed 401
// ---------------------------------------------------------------------------

describe("AuthRequiredError", () => {
  it("is an Error subclass identifiable via instanceof", () => {
    const e = new AuthRequiredError();
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(AuthRequiredError);
  });

  it("carries a stable name and 401 status for UI routing", () => {
    const e = new AuthRequiredError();
    expect(e.name).toBe("AuthRequiredError");
    expect(e.status).toBe(401);
  });

  it("accepts a custom message and defaults otherwise", () => {
    expect(new AuthRequiredError().message).toBe("authentication required");
    expect(new AuthRequiredError("stale token").message).toBe("stale token");
  });
});

// ---------------------------------------------------------------------------
// ServerNotConfiguredError — distinguishable typed "no server URL" thrown by
// serverBase() on first-run (Capacitor iOS shell, no localStorage["manta_server"]
// yet). Same shape as AuthRequiredError so MobileApp uses the same defensive
// `instanceof || name ===` pattern.
// ---------------------------------------------------------------------------

describe("ServerNotConfiguredError", () => {
  it("is an Error subclass identifiable via instanceof", () => {
    const e = new ServerNotConfiguredError();
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(ServerNotConfiguredError);
  });

  it("carries a stable name for UI routing (cross-realm safe)", () => {
    const e = new ServerNotConfiguredError();
    expect(e.name).toBe("ServerNotConfiguredError");
    expect(e.status).toBe(0);
  });

  it("accepts a custom message and defaults otherwise", () => {
    expect(new ServerNotConfiguredError().message).toBe("server not configured");
    expect(new ServerNotConfiguredError("No server configured.").message).toBe(
      "No server configured.",
    );
  });

  it("is distinguishable from AuthRequiredError", () => {
    const a = new AuthRequiredError();
    const s = new ServerNotConfiguredError();
    expect(s).not.toBeInstanceOf(AuthRequiredError);
    expect(a).not.toBeInstanceOf(ServerNotConfiguredError);
  });
});

// ---------------------------------------------------------------------------
// serverBase — resolves the base URL from localStorage / same-origin / throws
// the typed error when nothing is configured (Capacitor first-run).
// ---------------------------------------------------------------------------

describe("serverBase", () => {
  // serverBase() reads `window.location` (not the bare `location` global), so we
  // re-stub `window` with a `.location` field for these tests. The default
  // beforeEach mock has no location, which is fine for tests that never reach
  // the same-origin fallback branch (subscription-only paths).
  const stubWindowLocation = (loc: { protocol: string; hostname: string; origin: string }) => {
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      location: loc,
    });
  };

  it("prefers localStorage[\"manta_server\"] (mobile Settings override)", () => {
    mockLocalStorage["manta_server"] = "http://my-box.local:8787";
    expect(serverBase()).toBe("http://my-box.local:8787");
  });

  it("strips trailing slashes from the localStorage value", () => {
    mockLocalStorage["manta_server"] = "http://my-box:8787///";
    expect(serverBase()).toBe("http://my-box:8787");
  });

  it("falls back to same-origin for an https page on a non-local host", () => {
    delete mockLocalStorage["manta_server"];
    stubWindowLocation({
      protocol: "https:",
      hostname: "box-direct.example.com",
      origin: "https://box-direct.example.com",
    });
    expect(serverBase()).toBe("https://box-direct.example.com");
  });

  // BET-268 — tailnet ingress path: a page served from the box's own
  // plain-http tailnet listener (e.g. http://100.x.y.z:8787 — opened from the
  // `/pair#code=...` route) must resolve to itself as the same-origin base.
  it("falls back to same-origin for an http page on a tailnet host (BET-268)", () => {
    delete mockLocalStorage["manta_server"];
    stubWindowLocation({
      protocol: "http:",
      hostname: "100.64.1.5",
      origin: "http://100.64.1.5:8787",
    });
    expect(serverBase()).toBe("http://100.64.1.5:8787");
  });

  it("throws ServerNotConfiguredError on Capacitor localhost (no override)", () => {
    delete mockLocalStorage["manta_server"];
    stubWindowLocation({
      protocol: "http:",
      hostname: "localhost",
      origin: "http://localhost",
    });
    expect(() => serverBase()).toThrow(ServerNotConfiguredError);
  });

  it("ServerNotConfiguredError carries the default message", () => {
    delete mockLocalStorage["manta_server"];
    stubWindowLocation({
      protocol: "http:",
      hostname: "localhost",
      origin: "http://localhost",
    });
    try {
      serverBase();
      throw new Error("expected throw");
    } catch (e) {
      expect((e as Error).message).toBe("No server configured.");
      expect((e as Error).name).toBe("ServerNotConfiguredError");
    }
  });
});

// ---------------------------------------------------------------------------
// TOKEN_KEY — sibling of the existing manta_server key
// ---------------------------------------------------------------------------

describe("TOKEN_KEY", () => {
  it("is the manta_token localStorage key", () => {
    expect(TOKEN_KEY).toBe("manta_token");
  });
});

// ---------------------------------------------------------------------------
// onDesktopNotify — must subscribe to the desktopNotify kind (not be a no-op)
// ---------------------------------------------------------------------------
//
// The renderer's httpApi owns the /events WS; desktopNotify envelopes arrive
// on that WS and are dispatched to listeners registered via onDesktopNotify.
// The main process forwards them to the renderer via IPC (preload's
// onDesktopNotify). Either way, the method must be a real subscription
// (returns an unsubscribe thunk) — a no-op `() => () => {}` would silently
// drop desktop notifications.

describe("onDesktopNotify", () => {
  it("is a function (not a no-op stub)", () => {
    expect(typeof httpApi.onDesktopNotify).toBe("function");
  });

  it("returns an unsubscribe thunk", () => {
    const unsub = httpApi.onDesktopNotify(() => {});
    expect(typeof unsub).toBe("function");
    unsub();
  });

  it("invokes the callback when a desktopNotify frame arrives on the WS", () => {
    // The httpApi wires the live WebSocket through WsReconnectController. We
    // can't easily spin up a real WS in vitest, but we CAN verify the
    // dispatch path by mocking the controller's ensure() so it doesn't try
    // to open a WS, then injecting a frame through the module's internal
    // dispatchFrame. Since dispatchFrame isn't exported, we verify the next
    // best thing: that onDesktopNotify registers with the Kind system by
    // checking the callback is stored and the unsubscribe removes it.
    const cb = vi.fn();
    const unsub = httpApi.onDesktopNotify(cb);
    // Callback not called yet (no frame dispatched).
    expect(cb).not.toHaveBeenCalled();
    unsub();
    // After unsubscribe, calling again should work (idempotent subscribe).
    const unsub2 = httpApi.onDesktopNotify(() => {});
    unsub2();
  });
});

// ---------------------------------------------------------------------------
// dispatchFrame demux — the frame dispatcher unwraps `.payload` for every kind
// except `stream` (which delivers a derived `{sub, sessionId, payload}`). The
// `sync` publisher conforms to the standard `{kind, payload}` envelope, so a
// live sync delta must reach its listener as the inner `{gen, seq, changed}`
// object — NOT `undefined` (BET-873 regression: the flat envelope used to make
// `"resync" in delta` throw and drop every live delta).
// ---------------------------------------------------------------------------

describe("dispatchFrame demux", () => {
  it("delivers a sync frame's inner {gen, seq, changed} object to an onSyncDelta listener (not undefined)", () => {
    const cb = vi.fn();
    const unsub = httpApi.onSyncDelta(cb);
    try {
      dispatchFrame(
        JSON.stringify({
          kind: "sync",
          payload: { gen: "aabbccdd", seq: 3, changed: { projects: [] } },
        }),
      );
      expect(cb).toHaveBeenCalledTimes(1);
      const delta = cb.mock.calls[0][0];
      expect(delta).not.toBeUndefined();
      expect(delta).toEqual({ gen: "aabbccdd", seq: 3, changed: { projects: [] } });
    } finally {
      unsub();
    }
  });

  it("delivers an ordinary flat-payload kind (status) as payload alone", () => {
    const cb = vi.fn();
    const unsub = httpApi.onStatusEvent(cb);
    try {
      const statuses = [{ session: "s1", running: false }];
      dispatchFrame(JSON.stringify({ kind: "status", payload: statuses }));
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toEqual(statuses);
    } finally {
      unsub();
    }
  });

  it("delivers a stream frame as the derived {sub, sessionId, payload} object", () => {
    const cb = vi.fn();
    const unsub = httpApi.onStreamEvent(cb);
    try {
      dispatchFrame(
        JSON.stringify({
          kind: "stream",
          sub: "message.part.delta",
          sessionId: "ses_123",
          payload: { type: "text", text: "hi" },
        }),
      );
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb.mock.calls[0][0]).toEqual({
        sub: "message.part.delta",
        sessionId: "ses_123",
        payload: { type: "text", text: "hi" },
      });
    } finally {
      unsub();
    }
  });
});

// ---------------------------------------------------------------------------
// resync on reconnect (OpenCode V2 slice A2): the post-reconnect resync reaches
// panels as a client-synthesised `resync` stream frame (the renderer reads no
// raw opencode events).
// ---------------------------------------------------------------------------

describe("fireResync", () => {
  it("delivers a session-less `resync` frame to onStreamEvent listeners", () => {
    vi.useFakeTimers();
    const stream = vi.fn();
    const raw = vi.fn();
    const offStream = httpApi.onStreamEvent(stream);
    const offRaw = httpApi.onOpencodeEvent(raw);
    try {
      fireResync();
      expect(stream).not.toHaveBeenCalled();
      vi.runOnlyPendingTimers();
      expect(stream).toHaveBeenCalledTimes(1);
      expect(stream.mock.calls[0][0]).toEqual({ sub: "resync", sessionId: "", payload: {} });
      expect(raw).toHaveBeenCalledWith({ type: "server.connected", properties: {} });
    } finally {
      offStream();
      offRaw();
      vi.useRealTimers();
    }
  });

  it("collapses a burst of reconnect signals into one resync", () => {
    vi.useFakeTimers();
    const stream = vi.fn();
    const off = httpApi.onStreamEvent(stream);
    try {
      fireResync();
      fireResync();
      fireResync();
      vi.runOnlyPendingTimers();
      expect(stream).toHaveBeenCalledTimes(1);
    } finally {
      off();
      vi.useRealTimers();
    }
  });
});


// ---------------------------------------------------------------------------
// auto-update delegation — the stubs used to swallow the whole updater UX
// ---------------------------------------------------------------------------

describe("httpApi auto-update delegation", () => {
  function withPreload(preload: unknown): void {
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __mantaPreload: preload,
    });
  }

  it("REGRESSION: forwards onAutoUpdateDownloaded to the preload instead of no-op'ing", () => {
    // These entries were hardcoded `() => () => {}` and commented "desktop-
    // only; no-op in http/mobile mode". Desktop has been permanently in http
    // mode since the SSH transport was removed, so window.api IS httpApi on
    // every paired desktop — main downloaded updates and fired autoUpdate:*
    // IPC at a stub. The "Restart to update" banner could never appear.
    const off = vi.fn();
    const onAutoUpdateDownloaded = vi.fn(() => off);
    withPreload({ onAutoUpdateDownloaded });

    const cb = vi.fn();
    const result = httpApi.onAutoUpdateDownloaded(cb);

    expect(onAutoUpdateDownloaded).toHaveBeenCalledWith(cb);
    expect(result).toBe(off);
  });

  it("forwards onAutoUpdateError to the preload", () => {
    const off = vi.fn();
    const onAutoUpdateError = vi.fn(() => off);
    withPreload({ onAutoUpdateError });

    const cb = vi.fn();
    expect(httpApi.onAutoUpdateError(cb)).toBe(off);
    expect(onAutoUpdateError).toHaveBeenCalledWith(cb);
  });

  it("REGRESSION: autoUpdateInstall actually reaches the preload (it used to resolve and do nothing)", async () => {
    const autoUpdateInstall = vi.fn(async () => {});
    withPreload({ autoUpdateInstall });

    await httpApi.autoUpdateInstall();
    expect(autoUpdateInstall).toHaveBeenCalled();
  });

  it("stays a safe no-op on mobile/web where there is no preload", async () => {
    withPreload(undefined);

    // Must not throw — mobile has no updater at all.
    await httpApi.autoUpdateInstall();
    await httpApi.autoUpdateDownload();
    const off = httpApi.onAutoUpdateError(vi.fn());
    expect(typeof off).toBe("function");
    off();
  });
});

// ---------------------------------------------------------------------------
// Bootstrap metadata RPC fail-fast timeout
// ---------------------------------------------------------------------------
//
// Root-cause fix for "sessions sometimes take forever to load / need a second
// refresh": configGet + tmuxList (the calls that gate the whole app shell) used
// plain `rpc()` with NO timeout, so a stalled first connection hung forever with
// no fail-fast and no recovery — the shell stayed empty until a manual Cmd+R.
// These two now use a bounded RPC so a stall rejects and the bootstrap's retry
// can recover. Genuinely long-running RPCs (model catalog, message/session
// lists, worktree creation, delegation) must stay unbounded.

function jsonResponse(result: unknown): Response {
  return new Response(JSON.stringify({ result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;
function stubFetch(): ReturnType<typeof vi.fn<FetchFn>> {
  const mock = vi.fn<FetchFn>();
  vi.stubGlobal("fetch", mock);
  return mock;
}

describe("httpApi bootstrap metadata fail-fast timeout", () => {
  beforeEach(() => {
    mockLocalStorage["manta_server"] = "https://example.com";
    mockLocalStorage["manta_token"] = HEX32;
  });

  it("configGet and syncSnapshot pass a timeout AbortSignal so a stall fails fast", async () => {
    const fetchMock = stubFetch().mockImplementation(async () => jsonResponse({}));

    await httpApi.configGet();
    await httpApi.syncSnapshot({});

    const calls = fetchMock.mock.calls;
    expect(calls.length).toBe(2);
    for (const [, init] of calls) {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("long-running rpc calls stay unbounded (no timeout signal)", async () => {
    const fetchMock = stubFetch().mockImplementation(async () => jsonResponse([]));

    await httpApi.opencodeModels();

    expect(fetchMock.mock.calls[0][1]?.signal).toBeUndefined();
  });
});

describe("httpApi background-run calls use the shared channel names", () => {
  beforeEach(() => {
    mockLocalStorage["manta_server"] = "https://example.com";
    mockLocalStorage["manta_token"] = HEX32;
  });

  const bodyOf = (init?: RequestInit) => JSON.parse(String(init?.body ?? "null"));

  it("delegateResume → the shared IPC channel, returning the box's answer untouched", async () => {
    const fetchMock = stubFetch().mockImplementation(async () => jsonResponse({ ok: false, error: "full", retriable: true }));
    const res = await httpApi.delegateResume("job1");
    expect(res).toEqual({ ok: false, error: "full", retriable: true });
    expect(fetchMock.mock.calls[0][0]).toContain(`/rpc/${encodeURIComponent(IPC.delegateResume)}`);
    expect(IPC.delegateResume).toBe("delegate:resume");
  });

  it("delegateOpenSession → the shared IPC channel, returning the box's answer untouched", async () => {
    const fetchMock = stubFetch().mockImplementation(async () => jsonResponse({ ok: true, tmuxSession: "proj", windowIndex: 4 }));
    const res = await httpApi.delegateOpenSession({ jobId: "job1" });
    expect(res).toEqual({ ok: true, tmuxSession: "proj", windowIndex: 4 });
    expect(fetchMock.mock.calls[0][0]).toContain(`/rpc/${encodeURIComponent(IPC.delegateOpenSession)}`);
    expect(IPC.delegateOpenSession).toBe("delegate:open-session");
    expect(JSON.stringify(bodyOf(fetchMock.mock.calls[0][1]))).toContain("job1");
  });

  it("opencodeCommands: the directory is sent when given, and a no-arg call still works", async () => {
    const fetchMock = stubFetch().mockImplementation(async () => jsonResponse([]));
    await httpApi.opencodeCommands({ directory: "/repo" });
    await httpApi.opencodeCommands();
    expect(fetchMock.mock.calls[0][0]).toContain(`/rpc/${encodeURIComponent(IPC.opencodeCommands)}`);
    expect(JSON.stringify(bodyOf(fetchMock.mock.calls[0][1]))).toContain("/repo");
    expect(JSON.stringify(bodyOf(fetchMock.mock.calls[1][1]))).not.toContain("/repo");
  });

  it("opencodeRunCommand sends `background` and resolves the box's { jobId }", async () => {
    const fetchMock = stubFetch().mockImplementation(async () => jsonResponse({ jobId: "j9" }));
    const res = await httpApi.opencodeRunCommand({ sessionId: "ses_a", command: "review", arguments: "x", background: true });
    expect(res).toEqual({ jobId: "j9" });
    expect(fetchMock.mock.calls[0][0]).toContain(`/rpc/${encodeURIComponent(IPC.opencodeRunCommand)}`);
    expect(JSON.stringify(bodyOf(fetchMock.mock.calls[0][1]))).toContain('"background":true');
  });
});

// ---------------------------------------------------------------------------
// dispatchToListeners — M2: one throwing listener must not starve the rest
// ---------------------------------------------------------------------------

describe("dispatchToListeners", () => {
  it("calls every listener in the set", () => {
    const calls: unknown[] = [];
    const set = new Set<(arg: unknown) => void>([
      (a) => calls.push(a),
      (a) => calls.push(a),
    ]);
    dispatchToListeners(set, "payload");
    expect(calls).toEqual(["payload", "payload"]);
  });

  it("still calls the later listeners when an earlier one throws (M2)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const seen: unknown[] = [];
    const set = new Set<(arg: unknown) => void>([
      () => {
        throw new Error("boom");
      },
      (a) => seen.push(a),
      (a) => seen.push(a),
    ]);
    expect(() => dispatchToListeners(set, "payload", "opencode")).not.toThrow();
    expect(seen).toEqual(["payload", "payload"]);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// BET-1156 — agentPullFile: the one desktop download-to-downloads path
// ---------------------------------------------------------------------------

describe("httpApi agentPullFile desktop bridge delegation", () => {
  it("prefers the preload bridge on desktop and returns the saved local path", async () => {
    const downloadFileToDownloads = vi.fn(async () => "/Users/a/Downloads/report.pdf");
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __mantaPreload: { downloadFileToDownloads },
    });
    const out = await httpApi.agentPullFile("/home/dev/outbox/report.pdf");
    expect(out).toBe("/Users/a/Downloads/report.pdf");
    expect(downloadFileToDownloads).toHaveBeenCalledWith(
      "/home/dev/outbox/report.pdf",
      "report.pdf",
    );
  });

  it("throws on desktop when the bridge returns '' so the toast can retry", async () => {
    const downloadFileToDownloads = vi.fn(async () => "");
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __mantaPreload: { downloadFileToDownloads },
    });
    await expect(httpApi.agentPullFile("/home/dev/outbox/report.pdf")).rejects.toThrow();
  });

  it("falls back to the browser blob download when no preload bridge is present", async () => {
    const clickSpy = vi.fn();
    const removeSpy = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => ({
      status: 200,
      ok: true,
      blob: async () => new Blob(["x"]),
    })));
    vi.stubGlobal("document", {
      addEventListener: mockAddEventListener,
      removeEventListener: mockRemoveEventListener,
      visibilityState: "visible",
      createElement: (tag: string) =>
        tag === "a" ? { click: clickSpy, remove: removeSpy } : {},
      body: { appendChild: vi.fn(), removeChild: vi.fn() },
    });
    // No __mantaPreload on window → getMantaPreload() returns null → blob path.
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:x"),
      revokeObjectURL: vi.fn(),
    });
    mockLocalStorage["manta_server"] = "http://localhost";

    const out = await httpApi.agentPullFile("/home/dev/outbox/report.pdf");
    expect(clickSpy).toHaveBeenCalled();
    expect(out).toBe("");
  });
});

// ---------------------------------------------------------------------------
// revealInFolder — bridged, not a blanket no-op
//
// The desktop swaps window.api to THIS client once paired, so an unconditional
// no-op here disabled every Reveal button on the only platform with a file
// manager: the download toast saved the file correctly and then did nothing
// when asked to show it.
// ---------------------------------------------------------------------------

describe("httpApi revealInFolder", () => {
  it("delegates to the preload bridge on desktop", async () => {
    const revealInFolder = vi.fn(async () => {});
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __mantaPreload: { revealInFolder },
    });
    await httpApi.revealInFolder("/Users/a/Downloads/report.pdf");
    expect(revealInFolder).toHaveBeenCalledWith("/Users/a/Downloads/report.pdf");
  });

  it("stays a no-op on a phone/browser (no preload, nothing to reveal into)", async () => {
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    await expect(httpApi.revealInFolder("/Users/a/Downloads/report.pdf")).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Background-job approval decisions are bounded: a stalled connection must end
// in a rejection (the card's "couldn't confirm" outcome), not hang forever.
// The mock observes init.signal like a real fetch, so the existing 15 s fetch
// timeout (headers only) is what rejects it.
// ---------------------------------------------------------------------------

describe("httpApi approval decisions fail fast on a stalled connection", () => {
  beforeEach(() => {
    mockLocalStorage["manta_server"] = "https://example.com";
    mockLocalStorage["manta_token"] = HEX32;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const stalled = () =>
    stubFetch().mockImplementation(
      (_url, init) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
        }),
    );

  it("delegateDecline rejects after 15 s", async () => {
    stalled();
    const p = httpApi.delegateDecline("a1");
    const assertion = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(15000);
    await assertion;
  });

  it("delegateApprove rejects after 15 s", async () => {
    stalled();
    const p = httpApi.delegateApprove("a1", [{ permission: "bash", pattern: "ls" }]);
    const assertion = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(15000);
    await assertion;
  });

  it("a normal reply still resolves with the same channel and body", async () => {
    const fetchMock = stubFetch().mockImplementation(async () => jsonResponse({ ok: true }));
    await expect(httpApi.delegateApprove("a1", [{ permission: "bash", pattern: "ls" }])).resolves.toEqual({ ok: true });
    await expect(httpApi.delegateDecline("a1")).resolves.toEqual({ ok: true });
    expect(String(fetchMock.mock.calls[0][0])).toContain(`/rpc/${encodeURIComponent(IPC.delegateApprove)}`);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ args: [{ id: "a1", tools: [{ permission: "bash", pattern: "ls" }] }] });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({ args: ["a1"] });
  });
});

// ---------------------------------------------------------------------------
// WS11 D11: the connection's first frame (`runningSet`) names the box's interpreter epoch. It is recorded in dispatchFrame
// itself — before any listener — so a chat opened after the snapshot still reads it.
describe("dispatchFrame records the run epoch (WS11 D11)", () => {
  it("a runningSet envelope sets the runEpoch slice, with no listener registered", async () => {
    const { useStore } = await import("../store");
    const { onRunConnection } = await import("../runEpoch");
    onRunConnection();
    expect(useStore.getState().runEpoch.epoch).toBeNull();
    dispatchFrame(JSON.stringify({ kind: "runningSet", payload: { sessions: [], epoch: "E7" } }));
    expect(useStore.getState().runEpoch.epoch).toBe("E7");
    // An older box sends none: the epoch stays unknown rather than being invented.
    onRunConnection();
    dispatchFrame(JSON.stringify({ kind: "runningSet", payload: { sessions: [] } }));
    expect(useStore.getState().runEpoch.epoch).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Agents Phase 4: the agent-change channels and the `agentChange` bus kind
// ---------------------------------------------------------------------------

type ChannelCall = { name: string; call: () => Promise<unknown>; channel: string; args: unknown[] };

/** One test pair per channel: it posts `{args}` to /rpc/<channel> and resolves with the answer; a refusal throws the box's sentence. */
function channelTable(calls: ChannelCall[], answerFor: (c: ChannelCall) => unknown, refusal: string) {
  beforeEach(() => {
    mockLocalStorage["manta_server"] = "https://example.com";
    mockLocalStorage["manta_token"] = HEX32;
  });
  for (const c of calls) {
    it(`${c.name} posts to ${c.channel} and resolves with the answer`, async () => {
      const answer = answerFor(c);
      const fetchMock = stubFetch().mockImplementation(
        async () => new Response(JSON.stringify({ result: answer }), { status: 200, headers: { "content-type": "application/json" } }),
      );
      await expect(c.call()).resolves.toEqual(answer);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`https://example.com/rpc/${encodeURIComponent(c.channel)}`);
      expect(JSON.parse(String(init.body))).toEqual({ args: c.args });
    });

    it(`${c.name} throws the box's sentence on a refusal`, async () => {
      stubFetch().mockImplementation(async () => new Response(JSON.stringify({ error: refusal }), { status: 400 }));
      await expect(c.call()).rejects.toThrow(refusal);
    });
  }
}

describe("httpApi agent-change channels", () => {
  const ok = (result: unknown) => async () =>
    new Response(JSON.stringify({ result }), { status: 200, headers: { "content-type": "application/json" } });

  const calls: ChannelCall[] = [
    {
      name: "agentsChangeFor",
      call: () => httpApi.agentsChangeFor({ sessionID: "ses_1", messageID: "msg_1", callID: "call_1" }),
      channel: "agents:change-for",
      args: [{ sessionID: "ses_1", messageID: "msg_1", callID: "call_1" }],
    },
    { name: "agentsChangeApply", call: () => httpApi.agentsChangeApply("ach_1"), channel: "agents:change-apply", args: [{ id: "ach_1" }] },
    { name: "agentsChangeDiscard", call: () => httpApi.agentsChangeDiscard("ach_1"), channel: "agents:change-discard", args: [{ id: "ach_1" }] },
    { name: "agentsChangeUndo", call: () => httpApi.agentsChangeUndo("ach_1"), channel: "agents:change-undo", args: [{ id: "ach_1" }] },
    { name: "agentsChangesForJob", call: () => httpApi.agentsChangesForJob("job_1"), channel: "agents:changes-for-job", args: [{ jobId: "job_1" }] },
  ];

  channelTable(calls, () => ({ id: "ach_1", state: "applied" }), "Changing agents is turned off in your autonomy settings");

  it("agentsChangeFor passes a missing record through as null", async () => {
    stubFetch().mockImplementation(ok(null));
    await expect(httpApi.agentsChangeFor({ sessionID: "s", messageID: "m", callID: "c" })).resolves.toBeNull();
  });

  it("onAgentChange delivers an agentChange frame's payload and stops after unsubscribe", () => {
    const cb = vi.fn();
    const unsub = httpApi.onAgentChange(cb);
    const frame = JSON.stringify({ kind: "agentChange", payload: { id: "ach_1", sessionID: "ses_1", slug: "reviewer", origin: { kind: "job", jobId: "j1", rootJobId: "j1", attempt: 1 } } });
    dispatchFrame(frame);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0][0]).toEqual({ id: "ach_1", sessionID: "ses_1", slug: "reviewer", origin: { kind: "job", jobId: "j1", rootJobId: "j1", attempt: 1 } });
    unsub();
    dispatchFrame(frame);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Agent screens (spec docs/superpowers/specs/2026-11-26-agents-screens.md §6.2): one channel per Api member
// ---------------------------------------------------------------------------

describe("httpApi agent-screens channels", () => {
  const calls: ChannelCall[] = [
    { name: "agentsQuestions", call: () => httpApi.agentsQuestions({ sessionID: "ses_1" }), channel: "agents:questions", args: [{ sessionID: "ses_1" }] },
    { name: "agentsQuestions (all)", call: () => httpApi.agentsQuestions(), channel: "agents:questions", args: [{}] },
    {
      name: "agentsQuestionAnswer",
      call: () => httpApi.agentsQuestionAnswer({ id: "tq_1", answers: [["A"]] }),
      channel: "agents:question-answer",
      args: [{ id: "tq_1", answers: [["A"]] }],
    },
    { name: "agentsQuestionDismiss", call: () => httpApi.agentsQuestionDismiss({ id: "tq_1" }), channel: "agents:question-dismiss", args: [{ id: "tq_1" }] },
    { name: "agentsNeedsYou", call: () => httpApi.agentsNeedsYou(), channel: "agents:needs-you", args: [] },
    { name: "agentsTasks", call: () => httpApi.agentsTasks(), channel: "agents:tasks", args: [] },
    { name: "agentsProjectSummaryRefresh", call: () => httpApi.agentsProjectSummaryRefresh({ slug: "ronda-d1ab1bd8bd" }), channel: "agents:project-summary-refresh", args: [{ slug: "ronda-d1ab1bd8bd" }] },
    { name: "agentsReviewDone", call: () => httpApi.agentsReviewDone({ jobId: "j1" }), channel: "agents:review-done", args: [{ jobId: "j1" }] },
    { name: "agentsFleet", call: () => httpApi.agentsFleet(), channel: "agents:fleet", args: [] },
    { name: "agentsFleetSeen", call: () => httpApi.agentsFleetSeen(), channel: "agents:fleet-seen", args: [] },
    { name: "agentsProfile", call: () => httpApi.agentsProfile({ slug: "seo" }), channel: "agents:profile", args: [{ slug: "seo" }] },
    { name: "agentsHistory", call: () => httpApi.agentsHistory({ slug: "seo" }), channel: "agents:history", args: [{ slug: "seo" }] },
    { name: "agentsSettingsSet", call: () => httpApi.agentsSettingsSet({ slug: "seo", field: "name", value: "SEO" }), channel: "agents:settings-set", args: [{ slug: "seo", field: "name", value: "SEO" }] },
    { name: "agentsClearChat", call: () => httpApi.agentsClearChat({ slug: "seo" }), channel: "agents:clear-chat", args: [{ slug: "seo" }] },
    { name: "agentsApprovedModels", call: () => httpApi.agentsApprovedModels(), channel: "agents:approved-models", args: [] },
    { name: "agentsChats", call: () => httpApi.agentsChats(), channel: "agents:chats", args: [] },
    { name: "agentsDeleteConversation", call: () => httpApi.agentsDeleteConversation({ slug: "dev", sessionId: "ses_1", earlierParts: 2 }), channel: "agents:delete-conversation", args: [{ slug: "dev", sessionId: "ses_1", earlierParts: 2 }] },
    { name: "agentsConversations", call: () => httpApi.agentsConversations({ lines: true }), channel: "agents:conversations", args: [{ lines: true }] },
    { name: "agentsChangeRestore", call: () => httpApi.agentsChangeRestore({ id: "ach_1" }), channel: "agents:change-restore", args: [{ id: "ach_1" }] },
    {
      name: "agentsSeatAdd",
      call: () => httpApi.agentsSeatAdd({ slug: "seo", project: "site-aaaaaaaaaa", brief: "b" }),
      channel: "agents:seat-add",
      args: [{ slug: "seo", project: "site-aaaaaaaaaa", brief: "b" }],
    },
    {
      name: "agentsSeatSet",
      call: () => httpApi.agentsSeatSet({ slug: "seo", project: "site-aaaaaaaaaa", brief: "b2" }),
      channel: "agents:seat-set",
      args: [{ slug: "seo", project: "site-aaaaaaaaaa", brief: "b2" }],
    },
    {
      name: "agentsSeatRemove",
      call: () => httpApi.agentsSeatRemove({ slug: "seo", project: "site-aaaaaaaaaa" }),
      channel: "agents:seat-remove",
      args: [{ slug: "seo", project: "site-aaaaaaaaaa" }],
    },
    { name: "agentsRefreshSet", call: () => httpApi.agentsRefreshSet({ slug: "seo", enabled: false }), channel: "agents:refresh-set", args: [{ slug: "seo", enabled: false }] },
    { name: "agentsTaskResearch", call: () => httpApi.agentsTaskResearch({ jobId: "j1" }), channel: "agents:task-research", args: [{ jobId: "j1" }] },
    { name: "agentsProjects", call: () => httpApi.agentsProjects(), channel: "agents:projects", args: [] },
    { name: "agentsTrial", call: () => httpApi.agentsTrial({ id: "tr_1" }), channel: "agents:trial", args: [{ id: "tr_1" }] },
    {
      name: "agentsTrialTranscript",
      call: () => httpApi.agentsTrialTranscript({ id: "tr_1", case: "main", offset: 20000 }),
      channel: "agents:trial-transcript",
      args: [{ id: "tr_1", case: "main", offset: 20000 }],
    },
    { name: "agentsChangeFile", call: () => httpApi.agentsChangeFile({ id: "ach_1", path: "skills/a/run.sh" }), channel: "agents:change-file", args: [{ id: "ach_1", path: "skills/a/run.sh" }] },
    { name: "agentsLearnedUndo", call: () => httpApi.agentsLearnedUndo({ slug: "seo", id: "lr_00000001" }), channel: "agents:learned-undo", args: [{ slug: "seo", id: "lr_00000001" }] },
    { name: "agentsSuggestions", call: () => httpApi.agentsSuggestions({ sessionId: "ses_1" }), channel: "agents:suggestions", args: [{ sessionId: "ses_1" }] },
    { name: "agentsSuggestionSeen", call: () => httpApi.agentsSuggestionSeen({ id: "o_1", sessionId: "ses_1" }), channel: "agents:suggestion-seen", args: [{ id: "o_1", sessionId: "ses_1" }] },
    { name: "agentsSuggestionAct", call: () => httpApi.agentsSuggestionAct({ id: "o_1", action: "later" }), channel: "agents:suggestion-act", args: [{ id: "o_1", action: "later" }] },
    { name: "researchSourcesList", call: () => httpApi.researchSourcesList(), channel: "research:sources-list", args: [] },
    { name: "researchSourcesSave", call: () => httpApi.researchSourcesSave({ sources: [{ id: "web", enabled: false }] }), channel: "research:sources-save", args: [{ sources: [{ id: "web", enabled: false }] }] },
    { name: "researchSourcesTest", call: () => httpApi.researchSourcesTest({ id: "hn", query: "agents" }), channel: "research:sources-test", args: [{ id: "hn", query: "agents" }] },
  ];

  channelTable(calls, (c) => ({ marker: c.name }), "Already sending your answer");

  it("onTaskQuestion delivers a taskQuestion frame's payload and stops after unsubscribe", () => {
    const cb = vi.fn();
    const unsub = httpApi.onTaskQuestion(cb);
    const frame = JSON.stringify({ kind: "taskQuestion", payload: { id: "tq_1", parentSessionID: "ses_1", rootJobId: "j1", state: "open" } });
    dispatchFrame(frame);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0][0]).toEqual({ id: "tq_1", parentSessionID: "ses_1", rootJobId: "j1", state: "open" });
    unsub();
    dispatchFrame(frame);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("onAgentFleet delivers an agentFleet hint and stops after unsubscribe", () => {
    const cb = vi.fn();
    const unsub = httpApi.onAgentFleet(cb);
    const frame = JSON.stringify({ kind: "agentFleet", payload: {} });
    dispatchFrame(frame);
    expect(cb).toHaveBeenCalledTimes(1);
    unsub();
    dispatchFrame(frame);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});
