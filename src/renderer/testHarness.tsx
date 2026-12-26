// ===== ChatPanel render harness =====
//
// A test utility that mounts real renderer components (ChatPanel, Transcript,
// Composer, hooks) in a jsdom DOM with a mocked `window.api`, a mocked SSE
// event bus, and the real zustand store reset to a known baseline.
//
// WHY this exists (BET-63 step 1): ChatPanel is a ~4k-LoC container of
// interwoven effects/refs sharing closure state (SSE bus, pin-to-bottom,
// message/queue, voice, typeahead). Decomposing it (extracting Transcript /
// Composer / hooks) is the top regression risk flagged by BET-47. Without a
// way to actually MOUNT the component and drive events, that refactor is
// blind. This harness is the safety net: it lets a test render <ChatPanel>,
// push fake opencode events (replayed through the real box interpreter, see
// MockEventBus), and assert on the resulting DOM — no Electron, no live tmux.
//
// It is deliberately dependency-light: it uses `react-dom/client` against
// jsdom directly rather than @testing-library, so the repo's test tooling
// stays minimal (only `jsdom` is added). Files that use this harness MUST
// declare the jsdom environment with a docblock at the top:
//
//     // @vitest-environment jsdom
//
// so the 700+ pure-logic vitest files keep running in the default (node)
// environment with zero DOM overhead.

import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { VirtuosoMockContext } from "react-virtuoso";
import type { OpencodeEvent, StreamEnvelope } from "../shared/types";
import { useStore } from "./store";
import { resetHandoffStore } from "./handoffStore";
import { resetBoxCapabilities } from "./hooks/useBoxCapabilities";
import { SessionHeader } from "./SessionHeader";
// The REAL box-side interpreter. The renderer reads only interpreted frames
// (OpenCode V2 slice A2), so a test that wants to say "this V1 opencode event
// arrives" replays it through the production interpreter and the panel receives
// exactly the frames a live box would publish — no hand-written frame can drift
// from the mapping.
import { createStreamInterpreter } from "../server/streamInterp.mjs";
import { buildAccountRowStates } from "../server/accountsRowState.mjs";
import { proposeProjectName, proposeScratchName } from "../server/sessionNaming.mjs";
import { previewClose, closeSession } from "../server/sessionClose.mjs";
// The interpreter reads OpenCode V2 events; this harness's tests are written with
// V1-shaped literals, so each one is re-expressed as V2 first (test support only).
import { createV1ToV2 } from "../server/fixtures/v1EventsAsV2.mjs";

// React 18's `act` warns unless this global is set. jsdom test env only.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// framer-motion mounts motion.div components in jsdom and probes browser APIs
// jsdom lacks. Without these shims a framer-motion render throws on mount.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
// jsdom has no element scrolling: react-virtuoso calls scrollBy from a frame, which would surface as an unhandled error.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
if (typeof Element !== "undefined") (Element.prototype as any).scrollBy ??= () => {};
if (typeof window !== "undefined" && !window.matchMedia) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  });
}

// Opt-in jsdom stub for HTMLCanvasElement.prototype.getContext (@xterm's WebGL
// addon probes it at import time; jsdom throws). NOT applied at module scope:
// components branch on `if (!ctx) return;`, and a truthy ctx for every jsdom
// test would start an rAF draw loop. Call explicitly BEFORE the import.
export function installCanvasStub(): void {
  if (typeof HTMLCanvasElement === "undefined") return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (HTMLCanvasElement.prototype as any).getContext = function (this: any) {
    const noop = () => {};
    return {
      measureText: (text: unknown) => ({ width: String(text ?? "").length }),
      createLinearGradient: () => ({ addColorStop: noop }),
      createRadialGradient: () => ({ addColorStop: noop }),
      canvas: this,
      getImageData: () => ({ data: new Uint8ClampedArray(0) }),
    } as unknown as CanvasRenderingContext2D;
  };
}

// A subscriber registered via the mocked `window.api.onOpencodeEvent`.
type EventListener = (ev: OpencodeEvent) => void;

// A subscriber registered via the mocked `window.api.onStreamEvent`.
type StreamListener = (ev: StreamEnvelope) => void;

// The controllable SSE bus the harness hands back so a test can push events
// exactly as the box would broadcast them.
//   - `emit(rawEvent)`   replays a raw V1 opencode event through the real box
//                        interpreter (src/server/streamInterp.mjs) and delivers
//                        the frames it derives to the `onStreamEvent`
//                        listeners; the raw event is ALSO offered to any
//                        `onOpencodeEvent` listener (the renderer registers none
//                        — `listenerCount()` stays 0). A raw `server.connected`
//                        becomes the client-synthesised `resync` frame, as in
//                        httpApi.
//   - `emitStream(frame)` delivers one `StreamEnvelope` verbatim (frames the
//                        interpreter cannot derive from a single raw event, or a
//                        test that pins a frame shape directly).
export type MockEventBus = {
  emit: (ev: OpencodeEvent) => void;
  emitStream: (ev: StreamEnvelope) => void;
  listenerCount: () => number;
  streamListenerCount: () => number;
};

// A recording of the window.api calls a test may want to assert on. The mock
// api is a Proxy: any method not explicitly provided returns a resolved
// no-op so ChatPanel's many fire-and-forget calls don't throw.
export type MockApi = {
  calls: Record<string, unknown[][]>;
  // Explicit overrides for methods whose return value the component consumes.
  [k: string]: unknown;
};

// The defaults ChatPanel actually reads the resolved value of. Everything
// else falls through to the Proxy's resolved-undefined default.
function defaultApiImpl(): Record<string, unknown> {
  return {
    onOpencodeEvent: (fn: EventListener) => {
      busListeners.add(fn);
      return () => busListeners.delete(fn);
    },
    onStreamEvent: (fn: StreamListener) => {
      streamListeners.add(fn);
      return () => streamListeners.delete(fn);
    },
    opencodeOpenStream: () => Promise.resolve(),
    opencodeCloseStream: () => Promise.resolve(),
    opencodeMessages: () => Promise.resolve([]),
    opencodeModels: () => Promise.resolve([]),
    opencodeDefaultModel: () => Promise.resolve(null),
    opencodeVcsBranch: () => Promise.resolve(null),
    opencodeCommands: () => Promise.resolve([]),
    opencodeAgents: () => Promise.resolve([]),
    opencodeFindFiles: () => Promise.resolve([]),
    opencodeReferences: () => Promise.resolve([]),
    opencodeSetReferences: () => Promise.resolve({ ok: true }),
    opencodePrompt: () => Promise.resolve({ ok: true }),
    opencodeAbort: () => Promise.resolve(),
    scheduleList: () => Promise.resolve([]),
    scheduleDelete: () => Promise.resolve(),
    routinesSummary: () =>
      Promise.resolve({
        needsYou: 0,
        unread: 0,
        concurrency: 2,
        routines: [],
        lastRuns: {},
        needs: [],
        findings: [],
        running: [],
        waiting: [],
        followups: [],
        orphaned: [],
        tz: "UTC",
        now: 0,
      }),
    onRoutinesUpdated: () => () => {},
    pushRegisterApns: () => Promise.resolve({ ok: true, count: 0 }),
    secretsList: () => Promise.resolve([]),
    secretsSet: () => Promise.resolve({ ok: true }),
    secretsUpdate: () => Promise.resolve({ ok: true }),
    secretsSessionInfo: () => Promise.resolve({}),
    secretsDelete: () => Promise.resolve(),
    webhookList: () => Promise.resolve([]),
    webhookDelete: () => Promise.resolve(),
    progressGet: () => Promise.resolve(null),
    // A current box: it advertises the server-first capabilities (WS02) and no session is a background job.
    getServerVersion: () =>
      Promise.resolve({ version: "0.0.0", minClient: "0.0.0", opencodeVersion: "0.0.0", capabilities: ["chat-cards-1", "accounts-copy-1", "forge-pr-view-1", "forge-diff-view-1", "forge-inbox-view-1", "forge-messages-1", "transcript-runs-1"] }),
    // WS11 D4 (K2): the box builds every Accounts row's words from the same reads the card
    // makes; the harness runs the REAL box builder over the test's mocked reads.
    accountsRowStates: async () =>
      buildAccountRowStates({
        statuses: ((await window.api.opencodeProviderAuth({ action: "status" })) as { providers?: never[] }).providers ?? [],
        providers: await window.api.opencodeGetProviders().catch(() => []),
        snapshots: (useStore.getState().usage ?? []) as never[],
        health: await window.api.accountHealth().catch(() => null),
        nowMs: Date.now(),
      }),
    // WS11 D6 (S10): the close flow is the box's; the harness runs the REAL box functions over the test's mocked
    // primitives (git, tmux, project metadata), so what a test asserts is what the box would do.
    sessionsClosePreview: async (input: { project: string; windowIndex?: number }) =>
      previewClose({
        project: input.project,
        windowIndex: input.windowIndex,
        projects: useStore.getState().projects as never[],
        cleanOnClose: useStore.getState().worktreeCleanOnClose === true,
        isRunning: () => false,
      }),
    sessionsClose: async (input: { project: string; windowIndex?: number; dirtyWorktree?: "remove" | "keep" }) =>
      closeSession(input, {
        listProjects: async () => useStore.getState().projects as never[],
        cleanOnClose: async () => useStore.getState().worktreeCleanOnClose === true,
        removeWorktree: (a: { path: string; force: boolean }) => window.api.gitRemoveWorktree(a),
        killWindow: (a: { sessionName: string; windowIndex: number }) => window.api.tmuxKillWindow(a),
        killSession: (n: string) => window.api.tmuxKillSession(n),
        projectMetaDelete: (n: string) => window.api.projectMetaDelete(n),
        refresh: async () => {},
        warn: () => {},
      }),
    // WS11 D5 (S1): the box previews names; the harness runs the REAL box rules over an empty "taken" set.
    sessionsProposeName: async (input: { kind: "project" | "scratch"; hint?: string; cwd?: string }) =>
      input.kind === "scratch"
        ? proposeScratchName(input.hint ?? "", new Set<string>())
        : { name: proposeProjectName({ hint: input.hint, cwd: input.cwd }, new Set<string>()), hint: null },
    // The capability read mirrors whatever `getServerVersion` answers (a test overrides one).
    apiVersion: () => window.api.getServerVersion(),
    delegateJobForSession: () => Promise.resolve({ readOnly: false }),
    // Per-session model prefs (BET-1281): ChatPanel reads the box mirror through
    // the shared modelPrefs module. Empty by default unless a test overrides it.
    modelPrefsGet: () => Promise.resolve({ sessions: {}, recents: [] }),
    onModelPrefsUpdated: () => () => {},
    // Auto-handoff: an idle box (no records, no links) and a bus nobody writes to.
    handoffList: () => Promise.resolve({ records: [], links: null, continuation: null }),
    onHandoff: () => () => {},
    // Voice / files — component may probe these on mount.
    getPathForFile: () => "",
    clipboardReadImage: () => Promise.resolve(null),
    voiceListNotes: () => Promise.resolve([]),
    voiceFetchNote: () => Promise.resolve(new Blob()),
  };
}

// Shared listener set — a single bus per harness instance is enough for our
// tests (they mount one ChatPanel). Recreated by installMockApi.
let busListeners = new Set<EventListener>();
let streamListeners = new Set<StreamListener>();

// Install a mock `window.api` onto the jsdom window and return the bus +
// recorder. `overrides` lets a test supply a specific resolved value or a
// spy for any method.
//
// `absent` models the OTHER shape `window.api` really takes: on a fresh,
// unpaired desktop boot it is the preload OS-bridge SUBSET, where every
// httpApi-only method is `undefined`. The Proxy below answers every property
// with a function, so without this a test can never exercise a
// `if (!window.api.x)` guard — and the one time that mattered, an unguarded
// call threw from the commit phase and blanked the app on first launch.
// Listed props read back as `undefined`, exactly as the preload does.
export function installMockApi(
  overrides: Record<string, unknown> = {},
  { absent = [] as string[] }: { absent?: string[] } = {},
): { api: MockApi; bus: MockEventBus } {
  busListeners = new Set<EventListener>();
  streamListeners = new Set<StreamListener>();
  // A fresh mock is a fresh box: forget the capabilities the last one advertised.
  resetBoxCapabilities();
  const calls: Record<string, unknown[][]> = {};

  const deliverStream = (ev: StreamEnvelope) => {
    // Copy so a listener that unsubscribes mid-emit doesn't mutate the set
    // we're iterating.
    for (const fn of Array.from(streamListeners)) fn(ev);
  };
  // A fresh interpreter per install, on a fake clock that jumps 1s per raw
  // event: every message change lands outside the 100 ms coalescing window (one
  // frame per raw event, as the old raw handler saw), with no timers involved.
  let clock = 1_000_000;
  const interpreter = createStreamInterpreter({
    publish: (env: unknown) => deliverStream(env as StreamEnvelope),
    now: () => clock,
    setTimer: () => 0,
    clearTimer: () => {},
  });

  const v1ToV2 = createV1ToV2();
  const bus: MockEventBus = {
    emit: (ev) => {
      for (const fn of Array.from(busListeners)) fn(ev);
      if (ev.type === "server.connected") {
        deliverStream({ sub: "resync", sessionId: "", payload: {} });
        return;
      }
      clock += 1000;
      for (const v2 of v1ToV2(ev)) interpreter.interpret(v2);
    },
    emitStream: deliverStream,
    listenerCount: () => busListeners.size,
    streamListenerCount: () => streamListeners.size,
  };

  const impl = { ...defaultApiImpl(), ...overrides };
  const missing = new Set(absent);

  const target: MockApi = { calls };
  const proxy = new Proxy(target, {
    get(_t, prop: string) {
      if (prop === "calls") return calls;
      if (missing.has(prop)) return undefined;
      const provided = impl[prop];
      // Record + delegate to the provided impl if any; otherwise a
      // resolved-undefined no-op so unhandled fire-and-forget calls are safe.
      return (...args: unknown[]) => {
        (calls[prop] ??= []).push(args);
        if (typeof provided === "function") {
          return (provided as (...a: unknown[]) => unknown)(...args);
        }
        if (provided !== undefined) return provided;
        // `onX(cb)` subscriptions must synchronously return an unsubscribe fn
        // (components `return` it from a useEffect); covers current + future.
        if (/^on[A-Z]/.test(prop)) return () => {};
        return Promise.resolve(undefined);
      };
    },
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).api = proxy;
  return { api: proxy, bus };
}

// Reset the zustand store to a deterministic baseline so a mount doesn't
// depend on leftover state from a prior test. Only the fields ChatPanel reads
// need sane values; the rest keep their store defaults.
export function resetStore(
  partial: Partial<ReturnType<typeof useStore.getState>> = {},
): void {
  resetHandoffStore();
  act(() => {
    useStore.setState({
      chatAutoAllow: false,
      autoRenameSessions: false,
      defaultModel: null,
      cacheTtl: "1h",
      groqApiKey: "",
      pendingScreenshots: [],
      agentFileToast: null,
      ...partial,
    } as Partial<ReturnType<typeof useStore.getState>>);
  });
}

// Mount a React element into a fresh detached container and return a handle.
// `flush` runs microtasks + fake/real timers inside act() so effects settle.
export type Harness = {
  container: HTMLElement;
  root: Root;
  rerender: (el: React.ReactElement) => void;
  unmount: () => void;
  // Let queued microtasks (resolved promises from the mock api) and any
  // pending effects run, wrapped in act() to silence React warnings.
  flush: () => Promise<void>;
  html: () => string;
  text: () => string;
  /** Portal-aware query — Modal renders through a portal to document.body, so a
   *  dialog is NOT inside `container`. Use for anything rendered by <Modal>. */
  docQuery: <T extends Element = HTMLElement>(sel: string) => T | null;
  /** Portal-aware text — same reason as docQuery. */
  docText: () => string;
};

export type MountOptions = {
  // Rendering under React 18 StrictMode double-invokes effects (setup →
  // cleanup → setup) on mount. Harness code that depends on an effect
  // surviving that simulated remount opts in here, mirroring the production
  // app's <React.StrictMode> wrapper (main.tsx).
  strictMode?: boolean;
};

/** Install the mock `window.api`, mount `ui` and let its first reads settle: the open-a-component step most tests start with. */
export async function mountWithMockApi(ui: React.ReactElement, overrides: Record<string, unknown> = {}): Promise<{ h: Harness; api: MockApi }> {
  const { api } = installMockApi(overrides);
  const h = mount(ui);
  await h.flush();
  return { h, api };
}

export function mount(el: React.ReactElement, opts: MountOptions = {}): Harness {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  // jsdom has no real layout, so react-virtuoso would measure a 0-height
  // viewport and render no rows. VirtuosoMockContext (per Virtuoso's official
  // testing docs) lets the transcript render a deterministic subset of items
  // without a real scroll container. Inert for components that render no
  // Virtuoso.
  const wrap = (el: React.ReactElement) => (
    <VirtuosoMockContext.Provider value={{ viewportHeight: 1200, itemHeight: 60 }}>
      {opts.strictMode ? <StrictMode>{el}</StrictMode> : el}
    </VirtuosoMockContext.Provider>
  );
  act(() => {
    root.render(wrap(el));
  });
  const flush = async () => {
    await act(async () => {
      // Two macrotask hops drains the promise-chain fetches ChatPanel fires on
      // mount (cached → reconcile → models → branch), each `.then` scheduling
      // the next.
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
      await Promise.resolve();
    });
  };
  return {
    container,
    root,
    rerender: (next) => act(() => root.render(wrap(next))),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
    flush,
    html: () => container.innerHTML,
    text: () => container.textContent ?? "",
    docQuery: (sel) => document.body.querySelector(sel),
    docText: () => document.body.textContent ?? "",
  };
}

// Click a Checkbox the way a user does: on the visible box, not the sr-only
// BET-1537 (review cycle 2, duplication gate): the shared DOM-query helpers —
// previously copy-pasted in AccountsCard.test.tsx and ModelChecklist.test.tsx.
// ONE home next to clickCheckbox.

/** The first button whose trimmed text equals `text`, or null. */
export function buttonByText(h: Harness, text: string): HTMLButtonElement | null {
  for (const b of Array.from(h.container.querySelectorAll("button"))) {
    if ((b.textContent ?? "").trim() === text) return b;
  }
  return null;
}

/** The checkbox input with the given aria-label, or null (no climbing — the
 *  read-only counterpart of clickCheckbox). */
export function checkboxByLabel(h: Harness, label: string): HTMLInputElement | null {
  return (
    (Array.from(h.container.querySelectorAll('input[type="checkbox"]')).find(
      (i) => i.getAttribute("aria-label") === label,
    ) as HTMLInputElement | null) ?? null
  );
}

// Clicks the VISIBLE box of the M527 Checkbox with the given aria-label.
// The M527 Checkbox primitive renders a real `<input type="checkbox">`
// as `sr-only` (1px, clipped, invisible) inside a `<label>` next to a styled
// `span[aria-hidden]` box. A user clicks that box, and the real browser path is
// label-activation → the input's click — exactly where checkbox defects live.
// Driving the hidden input directly exercises a path no user can reach, so it
// reports green on a control nobody could operate (BET-1199).
//
// Locates the input by its accessible name (container first, then
// document.body for controls rendered through a Modal portal), climbs to the
// wrapping `<label>`, and dispatches a bubbling, cancelable click on the
// visible box inside act(). Throws if any step fails so a renamed ariaLabel
// fails loudly instead of silently doing nothing.
export function clickCheckbox(h: Harness, ariaLabel: string): void {
  const sel = `input[aria-label="${ariaLabel}"]`;
  const input =
    h.container.querySelector<HTMLElement>(sel) ?? h.docQuery<HTMLElement>(sel);
  if (!input) {
    throw new Error(
      `clickCheckbox: no checkbox with aria-label "${ariaLabel}" found`,
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (input.getAttribute("type") !== "checkbox") {
    throw new Error(
      `clickCheckbox: input "${ariaLabel}" is type "${input.getAttribute("type") ?? "?"}", not a checkbox`,
    );
  }
  const label = input.closest("label");
  if (!label) {
    throw new Error(`clickCheckbox: checkbox "${ariaLabel}" is not inside a <label>`);
  }
  const box = label.querySelector<HTMLElement>('span[aria-hidden="true"]');
  if (!box) {
    throw new Error(`clickCheckbox: checkbox "${ariaLabel}" has no visible box`);
  }
  act(() => {
    box.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

// Convenience: emit an event through the bus and flush.
export async function emitAndFlush(
  bus: MockEventBus,
  h: Harness,
  ev: OpencodeEvent,
): Promise<void> {
  act(() => bus.emit(ev));
  await h.flush();
}

// Convenience: emit a box-interpreted stream event through the stream bus and
// flush (BET-551 / §17).
export async function emitStreamAndFlush(
  bus: MockEventBus,
  h: Harness,
  ev: StreamEnvelope,
): Promise<void> {
  act(() => bus.emitStream(ev));
  await h.flush();
}

// ===== SessionHeader mount helper =====
//
// SessionHeader takes ~14 props, nearly all of which are inert scaffolding for
// any given assertion — a test that cares about the ⋯ menu's hover fill still
// has to name onFork/onCompact/onClear/onDelete/breadcrumb/mode/... to satisfy
// the type. Two separate suites (IconButton, MenuItem) hand-rolled the same
// `renderHeader()` and differed only in the context numbers, which the
// duplication gate correctly flagged as a clone.
//
// `overrides` is the escape hatch: pass only what the assertion is ABOUT. The
// default is the quiet case — no branch, no context (totalInput 0 hides the
// context pill so its trigger doesn't join a button count), session present so
// the ⋯ menu renders.
export function mountSessionHeader(
  overrides: Partial<React.ComponentProps<typeof SessionHeader>> = {},
): Harness {
  return mount(sessionHeaderElement(overrides));
}

/** The SessionHeader element `mountSessionHeader` mounts (so a test can `rerender` it with changed props). */
export function sessionHeaderElement(
  overrides: Partial<React.ComponentProps<typeof SessionHeader>> = {},
): React.ReactElement {
  return (
    <SessionHeader
      branch={null}
      ctxBreakdown={{
        freshInput: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalInput: 0,
        pct: 0,
        hasLimit: true,
        segments: [],
      }}
      ctxLimit={0}
      staleCache={{ isStale: false, idleMs: 0, staleTokens: 0, ttlMs: 0 }}
      modelName={null}
      hasSession
      onFork={() => {}}
      onCompact={() => {}}
      onClear={() => {}}
      onDelete={() => {}}
      breadcrumb={null}
      {...overrides}
    />
  );
}

/** Type into a React-controlled textarea, as a keyboard would. */
export async function typeInto(el: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/**
 * jsdom has no `HTMLDialogElement.showModal` / `close`: install what the browser does (the open attribute, focus on the autofocus
 * control, returnValue, a `close` event) so a native <dialog> component's own wiring is what a test exercises.
 */
export function installDialogPolyfill(): void {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
    this.dataset.modal = "true";
    (this.querySelector("[autofocus]") as HTMLElement | null)?.focus();
  };
  proto.close = function (this: HTMLDialogElement, value?: string) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    if (value !== undefined) this.returnValue = value;
    this.dispatchEvent(new Event("close"));
  };
}
