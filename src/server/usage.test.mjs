import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeWindow, createUsagePoller, ADAPTERS, rateLimitBackoffMs, carryForward, listLiveSnapshots, providerIDForAdapter } from "./usage.mjs";
import { usageWindowLabel } from "./usageAdapters/normalizeWindow.mjs";
import { claudeAdapter } from "./usageAdapters/claude.mjs";
import { codexAdapter } from "./usageAdapters/codex.mjs";
import { kimiAdapter } from "./usageAdapters/kimi.mjs";

// ----------------------------------------------------------------------------
// Test harness: a fake `fetch`-shaped Response — never touches the network.
// ----------------------------------------------------------------------------

function fakeResponse(status, body, headers = {}) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => lower[String(k).toLowerCase()] ?? null },
    json: async () => body,
  };
}

function makeAdapter(id, { detect, fetch: doFetch }) {
  return { id, providerIDs: [id], detect, fetch: doFetch };
}

// The poller warns (console.warn) on every adapter failure it handles; tests
// below silence it for the duration of a run and restore it afterwards.
async function withSilencedWarnings(run) {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    await run();
  } finally {
    console.warn = originalWarn;
  }
}

// An adapter whose every fetch throws a 429 — `retryAfterMs` undefined means
// the header is absent entirely (the bare-429 floor case).
function makeAlwaysRateLimited(id, retryAfterMs) {
  let calls = 0;
  const adapter = makeAdapter(id, {
    detect: async () => true,
    fetch: async () => {
      calls++;
      const err = new Error("rate limited");
      err.status = 429;
      if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
      throw err;
    },
  });
  return { adapter, getCalls: () => calls };
}

// An adapter that succeeds on call 1 and throws `makeError()` on call 2 — the
// "first poll ok, then the provider breaks" shape the carry-forward logic
// exists for.
function makeFlakyAdapter(makeError) {
  let calls = 0;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => {
      calls++;
      if (calls === 2) throw makeError();
      return { windows: [{ kind: "session", label: "s", pct: 42 }] };
    },
  });
  return { adapter, getCalls: () => calls };
}

// Codex adapter fetch with the standard injected deps, parameterized only by
// the response sample.
async function fetchCodexSample(sample) {
  return codexAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readToken: async () => "tok",
    now: () => 0,
  });
}

// ----------------------------------------------------------------------------
// normalizeWindow — pure
// ----------------------------------------------------------------------------

test("normalizeWindow: pct passthrough, rounded and clamped to 0-100", () => {
  assert.equal(normalizeWindow({ pct: 55 }).pct, 55);
  assert.equal(normalizeWindow({ pct: 55.6 }).pct, 56);
  assert.equal(normalizeWindow({ pct: 130 }).pct, 100);
  assert.equal(normalizeWindow({ pct: -5 }).pct, 0);
});

test("normalizeWindow: derives pct from used + limit", () => {
  const w = normalizeWindow({ used: 139, limit: 200 });
  assert.equal(w.pct, 70); // round(139/200*100) = round(69.5) = 70
  assert.equal(w.used, 139);
  assert.equal(w.limit, 200);
});

test("normalizeWindow: `models` derives from `scope`; explicit `models` wins; unscoped windows carry none", () => {
  const fromScope = normalizeWindow({ kind: "weekly_scoped:fable", pct: 10, scope: "Fable" });
  assert.deepEqual(fromScope.models, ["fable"]);
  assert.equal(fromScope.scope, "Fable", "scope kept as is");
  assert.equal(fromScope.kind, "weekly_scoped:fable", "kind kept as is");
  assert.deepEqual(normalizeWindow({ pct: 1, scope: "Sonnet 4.5" }).models, ["sonnet45"]);
  // explicit models wins over scope; tokens are normalised and de-duplicated
  assert.deepEqual(normalizeWindow({ pct: 1, scope: "Fable", models: ["Opus", "OPUS", "Claude-Sonnet"] }).models, ["opus", "claudesonnet"]);
  assert.deepEqual(normalizeWindow({ pct: 1, models: ["Opus"] }).models, ["opus"]);
  // empty / unnormalisable / non-string models ⇒ falls back to scope, else absent
  assert.deepEqual(normalizeWindow({ pct: 1, scope: "Fable", models: [] }).models, ["fable"]);
  assert.deepEqual(normalizeWindow({ pct: 1, scope: "Fable", models: ["—", 3] }).models, ["fable"]);
  assert.equal("models" in normalizeWindow({ pct: 1, models: ["—"] }), false);
  assert.equal("models" in normalizeWindow({ pct: 1, scope: "—" }), false);
  assert.equal("models" in normalizeWindow({ kind: "weekly", pct: 1 }), false);
  assert.equal("models" in normalizeWindow({ kind: "session", pct: 1, models: "fable" }), false);
});

test("normalizeWindow: derives used from remaining + limit, then pct", () => {
  const w = normalizeWindow({ remaining: 61, limit: 200 });
  assert.equal(w.used, 139);
  assert.equal(w.limit, 200);
  assert.equal(w.pct, 70);
});

test("normalizeWindow: counts may arrive as strings", () => {
  const w = normalizeWindow({ used: "139", limit: "200" });
  assert.equal(w.used, 139);
  assert.equal(w.limit, 200);
  assert.equal(w.pct, 70);

  const w2 = normalizeWindow({ remaining: "61", limit: "200" });
  assert.equal(w2.used, 139);
  assert.equal(w2.pct, 70);
});

test("normalizeWindow: limit === 0 (or missing denominators) drops the window", () => {
  assert.equal(normalizeWindow({ used: 5, limit: 0 }), null);
  assert.equal(normalizeWindow({ remaining: 5, limit: 0 }), null);
  assert.equal(normalizeWindow({ used: 5 }), null); // no limit at all
  assert.equal(normalizeWindow({ limit: 200 }), null); // no used/remaining
  assert.equal(normalizeWindow({}), null);
  assert.equal(normalizeWindow(null), null);
  assert.equal(normalizeWindow(undefined), null);
});

// Reviewer Nit 1: pct-passthrough wins over a `limit: 0` (correct, per the
// rule order), but `limit: 0` must never ride along onto the window — a
// popover doing `used / limit` would render "5 / 0".
test("normalizeWindow: an explicit pct never lets a limit:0 reach the window", () => {
  const w = normalizeWindow({ pct: 50, limit: 0 });
  assert.equal(w.pct, 50);
  assert.equal("limit" in w, false);

  // used:5 + limit:0, but pct also given → pct wins, used still reported,
  // limit still dropped (used alone without a limit is a normal, already-
  // supported shape — e.g. claude never sends absolutes at all).
  const w2 = normalizeWindow({ pct: 50, used: 5, limit: 0 });
  assert.equal(w2.used, 5);
  assert.equal("limit" in w2, false);
});

test("normalizeWindow: resetsAt — epoch seconds vs epoch ms vs ISO string", () => {
  // < 1e12 → treated as epoch seconds.
  assert.equal(normalizeWindow({ pct: 10, resetsAt: 1735689600 }).resetsAt, 1735689600000);
  // >= 1e12 → already ms.
  assert.equal(normalizeWindow({ pct: 10, resetsAt: 1735689600000 }).resetsAt, 1735689600000);
  // ISO string → Date.parse.
  const iso = normalizeWindow({ pct: 10, resetsAt: "2025-01-01T00:00:00.000Z" });
  assert.equal(iso.resetsAt, Date.parse("2025-01-01T00:00:00.000Z"));
  // Unparseable string → field dropped, window still valid (pct alone is enough).
  const bad = normalizeWindow({ pct: 10, resetsAt: "not-a-date" });
  assert.equal(bad.resetsAt, undefined);
  assert.equal(bad.pct, 10);
});

test("normalizeWindow: startedAt survives — epoch seconds vs epoch ms vs ISO string", () => {
  // < 1e12 → treated as epoch seconds, like resetsAt.
  assert.equal(normalizeWindow({ pct: 10, startedAt: 1735689600 }).startedAt, 1735689600000);
  // >= 1e12 → already ms.
  assert.equal(normalizeWindow({ pct: 10, startedAt: 1735689600000 }).startedAt, 1735689600000);
  // ISO string → Date.parse.
  const iso = normalizeWindow({ pct: 10, startedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(iso.startedAt, Date.parse("2026-01-01T00:00:00.000Z"));
  // Unparseable string → field dropped, window still valid.
  const bad = normalizeWindow({ pct: 10, startedAt: "not-a-date" });
  assert.equal(bad.startedAt, undefined);
  assert.equal(bad.pct, 10);
});

test("normalizeWindow: non-finite counts are dropped, not coerced to NaN/Infinity", () => {
  // used fails to coerce → falls through to "missing denominators" → null.
  assert.equal(normalizeWindow({ used: "abc", limit: 200 }), null);
  assert.equal(normalizeWindow({ remaining: "abc", limit: 200 }), null);
  assert.equal(normalizeWindow({ pct: "abc" }), null);
  // A window's own output never carries NaN/Infinity.
  const w = normalizeWindow({ used: 139, limit: 200 });
  assert.equal(Number.isFinite(w.pct), true);
});

test("normalizeWindow: kind/label/binding pass through", () => {
  const w = normalizeWindow({ kind: "weekly", label: "Weekly", pct: 41, binding: true });
  assert.equal(w.kind, "weekly");
  assert.equal(w.label, "Weekly");
  assert.equal(w.binding, true);
  // binding omitted entirely when not explicitly true.
  const w2 = normalizeWindow({ pct: 41 });
  assert.equal("binding" in w2, false);
});

// ----------------------------------------------------------------------------
// usageWindowLabel — pure
// ----------------------------------------------------------------------------

test("usageWindowLabel: unusable durations yield an empty label", () => {
  assert.equal(usageWindowLabel(0), "");
  assert.equal(usageWindowLabel(-1), "");
  assert.equal(usageWindowLabel(undefined), "");
  assert.equal(usageWindowLabel(null), "");
  assert.equal(usageWindowLabel("abc"), "");
});

test("usageWindowLabel: derives m/h/d from the window length in seconds", () => {
  assert.equal(usageWindowLabel(1800), "30m");
  assert.equal(usageWindowLabel(18000), "5h");
  assert.equal(usageWindowLabel(604800), "7d");
  assert.equal(usageWindowLabel(2592000), "30d");
});

// ----------------------------------------------------------------------------
// ADAPTERS registry
// ----------------------------------------------------------------------------

test("ADAPTERS registers the four code adapters plus each shipped descriptor reader", () => {
  const ids = ADAPTERS.map((a) => a.id).sort();
  // BET-1239: the descriptor-backed readers load from ./accountDescriptors/ and
  // land in the same registry as the code adapters. The four adapters are the
  // fixed base; the shipped descriptor set is the current worked example
  // ("openrouter") — adding another descriptor later widens this list.
  assert.deepEqual(ids, ["claude", "codex", "kimi", "opencode-go", "openrouter"]);
  for (const a of ADAPTERS) {
    assert.equal(typeof a.detect, "function");
    assert.equal(typeof a.fetch, "function");
    assert.equal(Array.isArray(a.providerIDs), true);
  }
});

// opencode 2.0.30 lists Kimi For Coding as one provider per region
// ("kimi-code-plan-global" = kimi.ai, "kimi-code-plan-cn" = kimi.com) — NOT
// "kimi-for-coding" (a 404 there; that string is now only a MODEL id) and not
// "moonshot" / "kimi". Pinning the exact array (not just "contains") so a
// stray extra id can't silently creep in and never match the active model in
// BET-USAGE-B's dial.
test("kimi adapter's providerIDs is exactly the two Kimi For Coding region ids", () => {
  assert.deepEqual(kimiAdapter.providerIDs, ["kimi-code-plan-global", "kimi-code-plan-cn"]);
});

// ----------------------------------------------------------------------------
// createUsagePoller
// ----------------------------------------------------------------------------

test("poller skips an adapter whose detect() is false — no snapshot, no fetch call", async () => {
  let fetchCalls = 0;
  const off = makeAdapter("off", {
    detect: async () => false,
    fetch: async () => {
      fetchCalls++;
      return { windows: [{ kind: "session", label: "s", pct: 1 }] };
    },
  });
  const on = makeAdapter("on", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct: 50 }] }),
  });
  const poller = createUsagePoller({ adapters: [off, on], now: () => 1000 });
  await poller.tick();
  assert.equal(fetchCalls, 0);
  assert.equal(poller.snapshots.length, 1);
  assert.equal(poller.snapshots[0].provider, "on");
  // BET-USAGE-B matches the renderer's active model against `providerIDs`,
  // not `provider` — pin that the poller copies it straight from the
  // adapter's own registry entry.
  assert.deepEqual(poller.snapshots[0].providerIDs, ["on"]);
});

test("poller reports a reading's health only for an adapter that opts in: ok after a good read, status + provider message after a failed one", async () => {
  const seen = [];
  let fail = null;
  const mk = (id, reportsHealth) => ({
    ...makeAdapter(id, {
      detect: async () => true,
      fetch: async () => {
        if (fail) throw Object.assign(new Error("usage failed"), fail);
        return { windows: [{ kind: "session", label: "s", pct: 5 }] };
      },
    }),
    ...(reportsHealth ? { reportsHealth: true } : {}),
  });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const poller = createUsagePoller({ adapters: [mk("go", true), mk("plain", false)], now: () => 1000, onReading: (r) => void seen.push(r) });
    await poller.tick();
    fail = { status: 403, providerMessage: "no go" };
    await poller.tick();
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(seen, [{ adapterId: "go", ok: true }, { adapterId: "go", ok: false, status: 403, message: "no go" }]);
});

test("poller quarantines a throwing adapter — the others' snapshots stay intact", async () => {
  const broken = makeAdapter("broken", {
    detect: async () => true,
    fetch: async () => {
      throw new Error("upstream shape changed");
    },
  });
  const healthy = makeAdapter("healthy", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct: 33 }] }),
  });
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    const poller = createUsagePoller({ adapters: [broken, healthy], now: () => 1000 });
    await poller.tick();
    assert.equal(poller.snapshots.length, 1);
    assert.equal(poller.snapshots[0].provider, "healthy");
    assert.equal(warnings.some((a) => String(a[0]).includes("broken")), true);
  } finally {
    console.warn = originalWarn;
  }
});

test("poller drops an adapter whose response has zero usable windows", async () => {
  const empty = makeAdapter("empty", {
    detect: async () => true,
    fetch: async () => ({ windows: [] }),
  });
  const poller = createUsagePoller({ adapters: [empty], now: () => 1000 });
  await poller.tick();
  assert.equal(poller.snapshots.length, 0);
});

test("poller keeps a balance-only snapshot (no windows) — an unfunded credit account is a valid snapshot (5g)", async () => {
  const balOnly = makeAdapter("cred", {
    detect: async () => true,
    fetch: async () => ({ kind: "credit", balance: 0, windows: [] }),
  });
  const poller = createUsagePoller({ adapters: [balOnly], now: () => 1000 });
  await poller.tick();
  assert.equal(poller.snapshots.length, 1);
  const snap = poller.snapshots[0];
  assert.equal(snap.balance, 0);
  assert.equal(snap.kind, "credit");
  assert.deepEqual(snap.windows, []);
});

test("poller carries the adapter-declared kind onto the snapshot (5e)", async () => {
  const sub = makeAdapter("subprov", {
    detect: async () => true,
    fetch: async () => ({ kind: "subscription", balance: 14.2, windows: [{ kind: "session", label: "s", pct: 20 }] }),
  });
  const poller = createUsagePoller({ adapters: [sub], now: () => 1000 });
  await poller.tick();
  assert.equal(poller.snapshots[0].kind, "subscription");
});

test("poller: a 429 with Retry-After backs off only that adapter, for exactly that long", async () => {
  let nowMs = 1_700_000_000_000;
  let rlFetchCalls = 0;
  const rateLimited = makeAdapter("rl", {
    detect: async () => true,
    fetch: async () => {
      rlFetchCalls++;
      if (rlFetchCalls === 1) {
        const err = new Error("rate limited");
        err.status = 429;
        err.retryAfterMs = 5 * 60_000; // 5 min — above floor, below ceiling, honoured verbatim
        throw err;
      }
      return { windows: [{ kind: "session", label: "s", pct: 10 }] };
    },
  });
  let okFetchCalls = 0;
  const ok = makeAdapter("ok", {
    detect: async () => true,
    fetch: async () => {
      okFetchCalls++;
      return { windows: [{ kind: "session", label: "s", pct: 20 }] };
    },
  });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const poller = createUsagePoller({ adapters: [rateLimited, ok], now: () => nowMs });

    await poller.tick(); // rl fails (429, backoff 5 min); ok succeeds
    assert.equal(rlFetchCalls, 1);
    assert.equal(okFetchCalls, 1);
    assert.equal(poller.snapshots.some((s) => s.provider === "rl"), false);

    nowMs += 2 * 60_000; // still inside the 5-minute backoff window
    await poller.tick();
    assert.equal(rlFetchCalls, 1, "rl must not be fetched again while backed off");
    assert.equal(okFetchCalls, 2);

    nowMs += 4 * 60_000; // 6 minutes elapsed since the 429 — backoff has expired
    await poller.tick();
    assert.equal(rlFetchCalls, 2, "rl is fetched again once its backoff expires");
    assert.equal(poller.snapshots.find((s) => s.provider === "rl").windows[0].pct, 10);
  } finally {
    console.warn = originalWarn;
  }
});

// Both 429-floor tests walk the same ladder: tick → still backed off one
// minute later → retried once 2 minutes have passed in total. They differ
// only in the 429's shape (no Retry-After header vs retry-after: 0).
async function assert429FloorsAt2Minutes({ retryAfterMs }) {
  let nowMs = 0;
  const { adapter: rl, getCalls } = makeAlwaysRateLimited("rl", retryAfterMs);
  await withSilencedWarnings(async () => {
    const poller = createUsagePoller({ adapters: [rl], now: () => nowMs });
    await poller.tick();
    assert.equal(getCalls(), 1);

    nowMs += 1 * 60_000; // just under the 2-minute floor (even retry-after: 0 lands here)
    await poller.tick();
    assert.equal(getCalls(), 1);

    nowMs += 2 * 60_000; // past 2 minutes total — retried
    await poller.tick();
    assert.equal(getCalls(), 2);
  });
}

test("poller: a bare 429 with no Retry-After floors at 2 minutes", () =>
  assert429FloorsAt2Minutes({ retryAfterMs: undefined }));

test("rateLimitBackoffMs: clamps into the 2-15 minute band", () => {
  assert.equal(rateLimitBackoffMs(undefined), 120_000);
  assert.equal(rateLimitBackoffMs(0), 120_000);
  assert.equal(rateLimitBackoffMs(30_000), 120_000); // below floor
  assert.equal(rateLimitBackoffMs(300_000), 300_000); // in band
  assert.equal(rateLimitBackoffMs(3_600_000), 900_000); // above ceiling
});

test("poller: a 429 carrying retry-after: 0 backs off 2 minutes, not 15 (regression)", () =>
  assert429FloorsAt2Minutes({ retryAfterMs: 0 }));

test("poller: a failing adapter's snapshot is carried forward (same ref, unchanged fetchedAt, nothing republished)", async () => {
  let nowMs = 1_000_000;
  const { adapter, getCalls } = makeFlakyAdapter(() => new Error("boom"));
  const published = [];
  await withSilencedWarnings(async () => {
    const poller = createUsagePoller({
      adapters: [adapter],
      now: () => nowMs,
      publish: (evt) => published.push(evt),
    });

    await poller.tick(); // success
    const first = poller.snapshots[0];
    assert.equal(first.fetchedAt, 1_000_000);
    assert.equal(published.length, 1);

    nowMs += 60_000; // 1 minute later the adapter throws
    await poller.tick();
    assert.equal(getCalls(), 2);
    assert.equal(poller.snapshots.length, 1, "snapshot still present after the failed tick");
    assert.equal(poller.snapshots[0], first, "the SAME object reference is carried forward");
    assert.equal(poller.snapshots[0].fetchedAt, 1_000_000, "fetchedAt untouched");
    assert.equal(published.length, 1, "the failed tick put nothing on the bus");
  });
});

test("poller: carry-forward across the backoff window keeps the snapshot present", async () => {
  let nowMs = 1_000_000;
  const { adapter, getCalls } = makeFlakyAdapter(() => {
    const err = new Error("rate limited");
    err.status = 429;
    return err;
  });
  await withSilencedWarnings(async () => {
    const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs });
    await poller.tick(); // success
    assert.equal(poller.snapshots.length, 1);
    const first = poller.snapshots[0];

    nowMs += 1 * 60_000; // 1 min later — bare 429 sets the 2-minute floor backoff
    await poller.tick();
    assert.equal(getCalls(), 2, "adapter was called on the failing tick");
    assert.equal(poller.snapshots.length, 1, "snapshot present after the 429");

    nowMs += 30_000; // still inside the 2-min backoff — adapter not even called
    await poller.tick();
    assert.equal(getCalls(), 2, "adapter not called while backed off");
    assert.equal(poller.snapshots.length, 1, "snapshot carried across the backoff window");
    assert.equal(poller.snapshots[0], first, "same reference carried");
  });
});

test("poller: carry-forward expires after 30 minutes with no successful fetch", async () => {
  let nowMs = 1_000_000;
  const { adapter, getCalls } = makeFlakyAdapter(() => new Error("boom"));
  await withSilencedWarnings(async () => {
    const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs });
    await poller.tick(); // success
    assert.equal(poller.snapshots.length, 1);

    nowMs += 31 * 60_000; // past the 30-minute carry-forward cap
    await poller.tick(); // fails again
    assert.equal(getCalls(), 2);
    assert.equal(poller.snapshots.length, 0, "snapshot dropped once older than the carry cap");
  });
});

test("poller: detect() flips to false → snapshot dropped on the very next tick, no carry-forward", async () => {
  let nowMs = 1_000_000;
  let detected = true;
  const adapter = makeAdapter("a", {
    detect: async () => detected,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct: 42 }] }),
  });
  const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs });
  await poller.tick(); // detected — snapshot present
  assert.equal(poller.snapshots.length, 1);

  nowMs += 60_000;
  detected = false; // credential gone — genuinely not connected
  await poller.tick();
  assert.equal(poller.snapshots.length, 0, "a missing credential clears the snapshot immediately");
});

// #96: a credential read that FAILED is not "not connected". detect() throwing is
// a failed poll — the last reading is carried, with a warning — while detect()
// answering false (no credential) still drops the reading at once (test above).
test("poller: detect() throwing keeps the last reading (carried forward, warned) — it is not 'not connected'", async () => {
  let nowMs = 1_000_000;
  let detectThrows = false;
  const adapter = makeAdapter("a", {
    detect: async () => {
      if (detectThrows) throw new Error("credential store unreachable");
      return true;
    },
    fetch: async () => ({ windows: [{ kind: "weekly", label: "7d", pct: 100, resetsAt: nowMs + 86_400_000 }] }),
  });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs });
    await poller.tick();
    const first = poller.snapshots[0];
    assert.equal(poller.snapshots.length, 1);

    nowMs += 60_000;
    detectThrows = true;
    await poller.tick();
    assert.equal(poller.snapshots.length, 1, "the reading survives a failed credential read");
    assert.equal(poller.snapshots[0], first, "the SAME object is carried");
    assert.equal(warnings.length, 1, "and the failure is warned about, not silent");
    assert.match(warnings[0], /credential store unreachable/);
  } finally {
    console.warn = originalWarn;
  }
});

test("poller: an exhausted window is carried until its reset, however long fetches keep failing", async () => {
  const HOUR = 3_600_000;
  let nowMs = 1_000_000;
  let failing = false;
  const resetsAt = nowMs + 72 * HOUR;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => {
      if (failing) throw new Error("boom");
      return { windows: [{ kind: "weekly", label: "7d", pct: 100, resetsAt }] };
    },
  });
  await withSilencedWarnings(async () => {
    const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs });
    await poller.tick();
    failing = true;

    nowMs += 40 * HOUR; // far past the 30-minute cap
    await poller.tick();
    assert.equal(poller.snapshots.length, 1, "still carried: the window is used up until it resets");
    assert.equal(poller.snapshots[0].windows[0].pct, 100);

    nowMs = resetsAt + 1; // the reset instant has passed: the old reading says nothing any more
    await poller.tick();
    assert.equal(poller.snapshots.length, 0, "dropped once the window has reset");
  });
});

test("poller: a window below its limit still ages out after 30 minutes (the exhausted rule is not a general extension)", async () => {
  let nowMs = 1_000_000;
  let failing = false;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => {
      if (failing) throw new Error("boom");
      return { windows: [{ kind: "weekly", label: "7d", pct: 99, resetsAt: nowMs + 72 * 3_600_000 }] };
    },
  });
  await withSilencedWarnings(async () => {
    const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs });
    await poller.tick();
    failing = true;
    nowMs += 31 * 60_000;
    await poller.tick();
    assert.equal(poller.snapshots.length, 0);
  });
});

// Boot: the poller starts from the last saved readings, so the router never
// sees "no Go reading" in the seconds before the first full poll finishes.
test("poller: seeded with saved readings, they are served before the first poll and replaced by it", async () => {
  const HOUR = 3_600_000;
  const T = 5_000_000_000;
  const exhausted = {
    provider: "a", providerIDs: ["a"], fetchedAt: T - 5 * HOUR,
    windows: [{ kind: "weekly", label: "7d", pct: 100, resetsAt: T + 10 * HOUR }],
  };
  const seed = { snapshots: [exhausted], seatSnapshots: [] };
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "weekly", label: "7d", pct: 20, resetsAt: T + 10 * HOUR }] }),
  });
  const poller = createUsagePoller({ adapters: [adapter], now: () => T, seed });
  assert.equal(poller.snapshots.length, 1, "served before any tick");
  assert.equal(poller.snapshots[0].windows[0].pct, 100);
  await poller.tick();
  assert.equal(poller.snapshots[0].windows[0].pct, 20, "the live reading replaces the saved one");
});

test("poller: a seed reading that is neither fresh nor exhausted-until-reset is not served", () => {
  const HOUR = 3_600_000;
  const T = 5_000_000_000;
  const old = { provider: "a", providerIDs: ["a"], fetchedAt: T - 5 * HOUR, windows: [{ kind: "weekly", label: "7d", pct: 40, resetsAt: T + HOUR }] };
  const reset = { provider: "b", providerIDs: ["b"], fetchedAt: T - 5 * HOUR, windows: [{ kind: "weekly", label: "7d", pct: 100, resetsAt: T - HOUR }] };
  const junk = [null, 7, { provider: 3 }, { provider: "c", windows: "x", fetchedAt: T }];
  const poller = createUsagePoller({ adapters: [], now: () => T, seed: { snapshots: [old, reset, ...junk], seatSnapshots: junk } });
  assert.deepEqual(poller.snapshots, []);
  assert.deepEqual(poller.seatSnapshots, []);
});

test("poller: every tick hands its readings to `persist`; a persist failure never fails the poll", async () => {
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct: 5 }] }),
  });
  const saved = [];
  let fail = false;
  const poller = createUsagePoller({
    adapters: [adapter],
    now: () => 1000,
    persist: (state) => {
      if (fail) throw new Error("disk full");
      saved.push(state);
    },
  });
  await poller.tick();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].snapshots[0].provider, "a");
  assert.deepEqual(saved[0].seatSnapshots, []);
  fail = true;
  await withSilencedWarnings(() => poller.tick());
  assert.equal(poller.snapshots.length, 1, "the poll itself still completed");
});

// Reviewer Block (cycle 1): a content-identical tick must still refresh
// `fetchedAt` — the frozen typedef says it means "epoch ms of the
// successful fetch", not "epoch ms of the last tick whose content changed".
// The dedupe rule from the issue governs the BUS PUBLISH only, so this
// asserts BOTH halves with an advancing clock across three ticks whose
// numbers never change: publish fires exactly once, AND
// poller.snapshots[0].fetchedAt keeps advancing tick after tick (the poller
// is alive and re-confirming, not frozen).
test("poller: identical consecutive results publish exactly once, but fetchedAt still advances every tick", async () => {
  let nowMs = 1_000_000;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct: 42 }] }),
  });
  const published = [];
  const poller = createUsagePoller({
    adapters: [adapter],
    now: () => nowMs,
    publish: (evt) => published.push(evt),
  });

  await poller.tick();
  assert.equal(poller.snapshots[0].fetchedAt, 1_000_000);

  nowMs += 600_000; // a full poll interval (10 min) later, same numbers
  await poller.tick();
  assert.equal(poller.snapshots[0].fetchedAt, 1_600_000, "fetchedAt must advance on a healthy re-confirm");

  nowMs += 600_000;
  await poller.tick();
  assert.equal(poller.snapshots[0].fetchedAt, 2_200_000);

  // Content never changed across all three ticks — the bus stayed quiet.
  assert.equal(published.length, 1);
  assert.equal(published[0].kind, "usage.updated");
});

test("poller: a genuine content change publishes again", async () => {
  let pct = 10;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct }] }),
  });
  const published = [];
  const poller = createUsagePoller({
    adapters: [adapter],
    now: () => 1000,
    publish: (evt) => published.push(evt),
  });
  await poller.tick();
  pct = 11;
  await poller.tick();
  assert.equal(published.length, 2);
});

test("poller: a snapshot whose ONLY change is balance publishes again (balance is in contentKey)", async () => {
  let balance = 14.2;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct: 20 }], balance }),
  });
  const published = [];
  const poller = createUsagePoller({
    adapters: [adapter],
    now: () => 1000,
    publish: (evt) => published.push(evt),
  });
  await poller.tick();
  assert.equal(published.length, 1);
  balance = 11.1; // windows unchanged — only the credit balance moved
  await poller.tick();
  assert.equal(published.length, 2, "a changed balance must surface a usage.updated");
});

test("poller: in-flight guard prevents overlapping ticks", async () => {
  let concurrent = 0;
  let maxConcurrent = 0;
  let calls = 0;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => {
      calls++;
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((resolve) => setTimeout(resolve, 10));
      concurrent--;
      return { windows: [{ kind: "session", label: "s", pct: 1 }] };
    },
  });
  const poller = createUsagePoller({ adapters: [adapter], now: () => 1000 });
  const p1 = poller.tick();
  const p2 = poller.tick(); // queued: never overlaps, runs once after p1
  const p3 = poller.tick(); // coalesces with p2
  await Promise.all([p1, p2, p3]);
  assert.equal(maxConcurrent, 1);
  assert.equal(calls, 2, "a tick asked for mid-poll runs once more afterwards (coalesced), never concurrently");
  await poller.tick();
  assert.equal(calls, 3, "an idle tick runs normally");
});

// ----------------------------------------------------------------------------
// Adapter: claude — captured sample payloads, fed inline (no fixture files)
// ----------------------------------------------------------------------------

test("claude adapter: used_percentage is preferred over utilization when both are present", async () => {
  const sample = { rate_limits: { five_hour: { utilization: 50, used_percentage: 93 } } };
  const snap = await claudeAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readCredentials: async () => ({ accessToken: "tok" }),
  });
  assert.equal(snap.windows.find((w) => w.kind === "session").pct, 93);
});

test("claude adapter: live shape (2026-08) — pools at the top level, no rate_limits wrapper, utilization already 0-100", async () => {
  // Captured live against api.anthropic.com/api/oauth/usage (2026-08): NOT
  // wrapped in `rate_limits`, and `utilization` is already a 0-100
  // percentage rather than the documented 0-1 fraction.
  const sample = {
    five_hour: {
      utilization: 58.0,
      resets_at: "2026-08-13T14:20:00.464248+00:00",
      limit_dollars: null,
      used_dollars: null,
      remaining_dollars: null,
    },
    seven_day: {
      utilization: 64.0,
      resets_at: "2026-08-13T22:00:00.464272+00:00",
      limit_dollars: null,
      used_dollars: null,
      remaining_dollars: null,
    },
    seven_day_opus: null,
    seven_day_sonnet: null,
  };
  const snap = await claudeAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readCredentials: async () => ({ accessToken: "tok" }),
  });
  assert.equal(snap.windows.length, 2);
  assert.equal(snap.windows.find((w) => w.kind === "session").pct, 58);
  assert.equal(snap.windows.find((w) => w.kind === "weekly").pct, 64);
  assert.equal("extras" in snap, false); // both per-model pools are null
});

test("claude adapter: still honours a rate_limits wrapper if a future build reintroduces one", async () => {
  const sample = { rate_limits: { five_hour: { utilization: 78.0 } } };
  const snap = await claudeAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readCredentials: async () => ({ accessToken: "tok" }),
  });
  assert.equal(snap.windows.find((w) => w.kind === "session").pct, 78);
});

test("claude adapter: no absolutes, no planLabel — never fabricated", async () => {
  const sample = { rate_limits: { five_hour: { utilization: 10 } } };
  const snap = await claudeAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readCredentials: async () => ({ accessToken: "tok" }),
  });
  assert.equal("planLabel" in snap, false);
  assert.equal("used" in snap.windows[0], false);
  assert.equal("limit" in snap.windows[0], false);
});

test("claude adapter: a 1% reading is 1%, not 100% (reset-time regression)", async () => {
  const sample = { five_hour: { utilization: 1, resets_at: "2026-08-18T19:20:00.000Z" } };
  const snap = await claudeAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readCredentials: async () => ({ accessToken: "tok" }),
  });
  assert.equal(snap.windows.find((w) => w.kind === "session").pct, 1);
});

test("claude adapter: a 100% window reports exhausted", async () => {
  const sample = { rate_limits: { five_hour: { utilization: 100 } } };
  const snap = await claudeAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readCredentials: async () => ({ accessToken: "tok" }),
  });
  assert.equal(snap.exhausted, true);
});

test("claude adapter: detect() requires a non-empty accessToken", async () => {
  assert.equal(await claudeAdapter.detect({ readCredentials: async () => ({ accessToken: "x" }) }), true);
  assert.equal(await claudeAdapter.detect({ readCredentials: async () => null }), false);
  assert.equal(await claudeAdapter.detect({ readCredentials: async () => ({}) }), false);
});

test("claude adapter: propagates 429 status + Retry-After as retryAfterMs", async () => {
  await assert.rejects(
    claudeAdapter.fetch({
      fetchImpl: async () => fakeResponse(429, {}, { "Retry-After": "30" }),
      readCredentials: async () => ({ accessToken: "tok" }),
    }),
    (err) => {
      assert.equal(err.status, 429);
      assert.equal(err.retryAfterMs, 30000);
      return true;
    },
  );
});

// ----------------------------------------------------------------------------
// Adapter: codex
// ----------------------------------------------------------------------------

test("codex adapter: prefers reset_at, falls back to now + reset_after_seconds", async () => {
  const sample = {
    rate_limit: {
      primary_window: { used_percent: 36, reset_after_seconds: 13200 },
      secondary_window: { used_percent: 91, reset_at: 1735700000000 },
    },
    plan_type: "plus",
    credits: { balance: 14.2 },
  };
  const snap = await codexAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readToken: async () => "tok",
    now: () => 1_700_000_000_000,
  });
  assert.equal(snap.planLabel, "Plus");
  const session = snap.windows.find((w) => w.kind === "session");
  assert.equal(session.pct, 36);
  assert.equal(session.resetsAt, 1_700_000_000_000 + 13200 * 1000);
  const weekly = snap.windows.find((w) => w.kind === "weekly");
  assert.equal(weekly.pct, 91);
  assert.equal(weekly.resetsAt, 1735700000000);
  assert.equal(snap.extras.find((e) => e.label === "Credits balance").value, "14.2");
  assert.equal(snap.balance, 14.2, "credits balance promoted to the top-level balance field");
  assert.equal("exhausted" in snap, false, "a positive balance with windows < 100% is not exhausted");
});

test("codex adapter: a negative balance is preserved as negative and reports exhausted", async () => {
  const sample = {
    rate_limit: { primary_window: { used_percent: 30, reset_after_seconds: 60 } },
    credits: { balance: -4.5 },
  };
  const snap = await codexAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readToken: async () => "tok",
    now: () => 0,
  });
  assert.equal(snap.balance, -4.5, "negative (overdrawn) balance is not clamped");
  assert.equal(snap.extras.find((e) => e.label === "Credits balance").value, "-4.5");
  assert.equal(snap.exhausted, true, "a balance <= 0 means the account will refuse work");
});

test("codex adapter: a 100% window reports exhausted even with a positive balance", async () => {
  const sample = {
    rate_limit: { primary_window: { used_percent: 100, reset_after_seconds: 60 } },
    credits: { balance: 10 },
  };
  const snap = await codexAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readToken: async () => "tok",
    now: () => 0,
  });
  assert.equal(snap.balance, 10);
  assert.equal(snap.exhausted, true, "a window at 100% is exhausted regardless of balance");
});

test("codex adapter: absent credits balance stays undefined, never 0", async () => {
  const sample = { rate_limit: { primary_window: { used_percent: 5, reset_after_seconds: 60 } } };
  const snap = await fetchCodexSample(sample);
  assert.equal("balance" in snap, false, "no credits field → no balance key at all");
  assert.equal(snap.balance, undefined, "absent balance is undefined, not 0");
  assert.equal("exhausted" in snap, false);
});

test("codex adapter: no credits, no plan_type — extras/planLabel omitted, not fabricated", async () => {
  const sample = { rate_limit: { primary_window: { used_percent: 5, reset_after_seconds: 60 } } };
  const snap = await fetchCodexSample(sample);
  assert.equal("planLabel" in snap, false);
  assert.equal("extras" in snap, false);
});

test("codex adapter: a 30-day primary window is labelled 30d, not Session (5h)", async () => {
  const sample = {
    rate_limit: {
      primary_window: { used_percent: 3, limit_window_seconds: 2592000, reset_at: 1735700000000 },
      secondary_window: { used_percent: 91, reset_at: 1735700000000 },
    },
  };
  const snap = await codexAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readToken: async () => "tok",
    now: () => 1_700_000_000_000,
  });
  const session = snap.windows.find((w) => w.kind === "session");
  assert.equal(session.label, "30d");
});

test("codex adapter: a window with no limit_window_seconds still yields a usable window with empty label", async () => {
  const sample = {
    rate_limit: { primary_window: { used_percent: 5, reset_at: 1735700000000 } },
  };
  const snap = await codexAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readToken: async () => "tok",
    now: () => 1_700_000_000_000,
  });
  const session = snap.windows.find((w) => w.kind === "session");
  assert.ok(session, "a pct with no duration still produces a window");
  assert.equal(session.label, "");
  assert.equal(session.pct, 5);
});

test("codex adapter: spanMs comes from limit_window_seconds (a 7-day primary window is 7 d long and stays kind session); absent seconds → no spanMs", async () => {
  const get = async (sample) =>
    (await codexAdapter.fetch({ fetchImpl: async () => fakeResponse(200, sample), readToken: async () => "tok", now: () => 1_700_000_000_000 })).windows;
  const [primary, secondary] = await get({
    rate_limit: {
      primary_window: { used_percent: 47, limit_window_seconds: 604800, reset_at: 1735700000000 },
      secondary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: 1735700000000 },
    },
  });
  assert.deepEqual([primary.kind, primary.label, primary.spanMs], ["session", "7d", 7 * 86_400_000]);
  assert.equal(secondary.spanMs, 5 * 3_600_000);
  const [bare] = await get({ rate_limit: { primary_window: { used_percent: 5, reset_at: 1735700000000 } } });
  assert.equal("spanMs" in bare, false);
});

test("claude adapter: session windows are 5 h, weekly (and model-scoped weekly) windows 7 d", async () => {
  const sample = {
    five_hour: { utilization: 58, resets_at: "2026-08-13T14:20:00+00:00" },
    seven_day: { utilization: 64, resets_at: "2026-08-13T22:00:00+00:00" },
    limits: [{ group: "weekly", percent: 12, resets_at: "2026-08-13T22:00:00+00:00", scope: { model: { display_name: "Fable" } } }],
  };
  const snap = await claudeAdapter.fetch({ fetchImpl: async () => fakeResponse(200, sample), readCredentials: async () => ({ accessToken: "tok" }) });
  const by = (k) => snap.windows.find((w) => w.kind === k);
  assert.equal(by("session").spanMs, 5 * 3_600_000);
  assert.equal(by("weekly").spanMs, 7 * 86_400_000);
  assert.equal(by("weekly_scoped:fable").spanMs, 7 * 86_400_000);
});

test("normalizeWindow: spanMs passes through only when a positive number", () => {
  assert.equal(normalizeWindow({ pct: 5, spanMs: 18_000_000 }).spanMs, 18_000_000);
  assert.equal(normalizeWindow({ pct: 5, spanMs: "604800000" }).spanMs, 604_800_000);
  for (const bad of [0, -1, NaN, "x", null, undefined]) assert.equal("spanMs" in normalizeWindow({ pct: 5, spanMs: bad }), false, String(bad));
});

test("codex adapter: detect() requires a non-empty token", async () => {
  assert.equal(await codexAdapter.detect({ readToken: async () => "tok" }), true);
  assert.equal(await codexAdapter.detect({ readToken: async () => null }), false);
  assert.equal(await codexAdapter.detect({ readToken: async () => "" }), false);
});

// ----------------------------------------------------------------------------
// Adapter: kimi — string counts + remaining-only cases
// ----------------------------------------------------------------------------

test("kimi adapter: weekly (string counts) + session (300-minute limits entry, remaining-only)", async () => {
  const sample = {
    usage: { limit: "7168", used: "2214", resetTime: "2025-01-12T16:00:00.000Z" },
    limits: [
      { window: { duration: 1, timeUnit: "day" }, detail: { limit: 1000, used: 500 } }, // decoy
      { window: { duration: 300, timeUnit: "minute" }, detail: { limit: 200, remaining: 61, resetTime: 1735700000 } },
    ],
  };
  const snap = await kimiAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readKey: async () => "key",
  });
  assert.equal(snap.provider, "kimi");
  assert.equal("planLabel" in snap, false); // no planLabel on this endpoint, per spec
  assert.equal(snap.windows[0].kind, "session"); // shortest-first ordering contract

  const weekly = snap.windows.find((w) => w.kind === "weekly");
  assert.equal(weekly.used, 2214);
  assert.equal(weekly.limit, 7168);
  assert.equal(weekly.pct, Math.round((2214 / 7168) * 100));
  assert.equal(weekly.resetsAt, Date.parse("2025-01-12T16:00:00.000Z"));

  const session = snap.windows.find((w) => w.kind === "session");
  assert.equal(session.used, 139); // 200 - 61 (remaining-only plan)
  assert.equal(session.limit, 200);
  assert.equal(session.pct, 70);
  assert.equal(session.resetsAt, 1735700000000); // epoch seconds → ms
});

test("kimi adapter: a window at/over its limit reports exhausted", async () => {
  const sample = {
    usage: { limit: 200, used: 200 },
    limits: [{ window: { duration: 300, timeUnit: "minute" }, detail: { limit: 200, used: 200 } }],
  };
  const snap = await kimiAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readKey: async () => "key",
  });
  assert.equal(snap.exhausted, true);
});

test("kimi adapter: a 5h window given in hours (not minutes) still resolves", async () => {
  const sample = {
    usage: { limit: 100, used: 10 },
    limits: [{ window: { duration: 5, timeUnit: "hour" }, detail: { limit: 200, used: 50 } }],
  };
  const snap = await kimiAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readKey: async () => "key",
  });
  const session = snap.windows.find((w) => w.kind === "session");
  assert.ok(session);
  assert.equal(session.used, 50);
});

test("kimi adapter: no matching 300-minute entry → session window simply absent", async () => {
  const sample = {
    usage: { limit: 100, used: 10 },
    limits: [{ window: { duration: 1, timeUnit: "day" }, detail: { limit: 1000, used: 1 } }],
  };
  const snap = await kimiAdapter.fetch({
    fetchImpl: async () => fakeResponse(200, sample),
    readKey: async () => "key",
  });
  assert.equal(snap.windows.some((w) => w.kind === "session"), false);
  assert.equal(snap.windows.some((w) => w.kind === "weekly"), true);
});

test("kimi adapter: detect() requires a non-empty key", async () => {
  assert.equal(await kimiAdapter.detect({ readKey: async () => "key" }), true);
  assert.equal(await kimiAdapter.detect({ readKey: async () => null }), false);
  assert.equal(await kimiAdapter.detect({ readKey: async () => "" }), false);
});

// A Kimi usage endpoint that notes which URL it was asked and with which key.
const recordingKimiFetch = (calls) => async (url, init) => {
  calls.push({ url, auth: init.headers.Authorization });
  return fakeResponse(200, { usage: { limit: 100, used: 10 } });
};

// The meter reads the region that HOLDS the key (BET-72) — never a fixed one.
test("kimi adapter: a kimi.ai-only user is detected and read from the kimi.ai endpoint with their key", async () => {
  const keys = { "kimi-code-plan-global": "global-key" };
  const readKey = async (providerID) => keys[providerID] ?? "";
  assert.equal(await kimiAdapter.detect({ readKey }), true);
  const calls = [];
  const snap = await kimiAdapter.fetch({
    readKey,
    fetchImpl: recordingKimiFetch(calls),
  });
  assert.deepEqual(calls, [{ url: "https://api.kimi.ai/coding/v1/usages", auth: "Bearer global-key" }]);
  assert.equal(snap.provider, "kimi");
});

test("kimi adapter: a kimi.com-only user is read from the kimi.com endpoint with their key (not kimi.ai first)", async () => {
  const keys = { "kimi-code-plan-cn": "cn-key" };
  const readKey = async (providerID) => keys[providerID] ?? "";
  const calls = [];
  await kimiAdapter.fetch({
    readKey,
    fetchImpl: recordingKimiFetch(calls),
  });
  assert.deepEqual(calls, [{ url: "https://api.kimi.com/coding/v1/usages", auth: "Bearer cn-key" }]);
});

test("kimi adapter: a box holding a key in BOTH regions reads kimi.ai's (the order a key is tried at connect)", async () => {
  const readKey = async (providerID) => (providerID === "kimi-code-plan-cn" ? "cn-key" : "global-key");
  const calls = [];
  await kimiAdapter.fetch({
    readKey,
    fetchImpl: recordingKimiFetch(calls),
  });
  assert.deepEqual(calls, [{ url: "https://api.kimi.ai/coding/v1/usages", auth: "Bearer global-key" }]);
  assert.equal(await providerIDForAdapter("kimi", { readKey }), "kimi-code-plan-global");
});

test("kimi adapter: no key in either region → detect false and fetch refuses", async () => {
  const readKey = async () => "";
  assert.equal(await kimiAdapter.detect({ readKey }), false);
  await assert.rejects(kimiAdapter.fetch({ readKey, fetchImpl: async () => { throw new Error("must not call"); } }), /no Kimi Code API key/);
});

// The "Keep going" resume pins its model to an opencode providerID; for Kimi that is the region holding the key.
test("providerIDForAdapter('kimi') answers the region that holds the key, null when Kimi isn't connected", async () => {
  const holds = (region) => async (providerID) => (providerID === region ? "k" : "");
  assert.equal(await providerIDForAdapter("kimi", { readKey: holds("kimi-code-plan-cn") }), "kimi-code-plan-cn");
  assert.equal(await providerIDForAdapter("kimi", { readKey: holds("kimi-code-plan-global") }), "kimi-code-plan-global");
  assert.equal(await providerIDForAdapter("kimi", { readKey: async () => "" }), null);
});

test("providerIDForAdapter: single-provider adapters answer their one id; unknown or non-string answers null", async () => {
  assert.equal(await providerIDForAdapter("claude"), "anthropic");
  assert.equal(await providerIDForAdapter("codex"), "openai");
  assert.equal(await providerIDForAdapter("nope"), null);
  assert.equal(await providerIDForAdapter(undefined), null);
});

// ----------------------------------------------------------------------------
// Stale-window handling (BET-965)
// ----------------------------------------------------------------------------

test("poller: a window past its reset instant is published stale, values carried forward unchanged", async () => {
  let nowMs = 1000;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => ({
      windows: [{ kind: "session", label: "s", pct: 78, used: 78, resetsAt: 500 }],
    }),
  });
  const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs });
  await poller.tick();
  const w = poller.snapshots[0].windows[0];
  assert.equal(w.stale, true);
  assert.equal(w.pct, 78, "carry-forward must not alter the pct");
  assert.equal(w.used, 78, "carry-forward must not alter reported absolutes");
});

test("poller: a window with resetsAt in the future has no stale key", async () => {
  let nowMs = 1000;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct: 50, resetsAt: 5000 }] }),
  });
  const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs });
  await poller.tick();
  const w = poller.snapshots[0].windows[0];
  assert.equal("stale" in w, false, "future resetsAt must not attach stale (only-attach-when-true)");
});

test("poller: a window with no resetsAt is never marked stale", async () => {
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "s", pct: 50 }] }),
  });
  const poller = createUsagePoller({ adapters: [adapter], now: () => 1000 });
  await poller.tick();
  const w = poller.snapshots[0].windows[0];
  assert.equal("stale" in w, false);
});

// A deterministic replacement for the poller's real retry timers (BET-1485):
// armed retries sit in a queue until the test fires them, so the re-poll
// count no longer depends on 5ms real timers surviving parallel test load.
function makeFakeRetryTimers() {
  const queue = [];
  const timers = {
    setTimeout: (fn) => {
      queue.push(fn);
      return queue.length - 1;
    },
    clearTimeout: (id) => {
      queue[id] = null;
    },
  };
  // Fire every armed retry, let each resulting tick finish (its awaits are
  // already-resolved promises, so microtasks drain before setImmediate), then
  // repeat until nothing is armed. The guard turns a runaway re-arm loop
  // (bound exceeded) into a failure instead of a hang.
  const fireAll = async () => {
    for (let rounds = 0; ; rounds++) {
      if (rounds > 5) {
        throw new Error("retry queue kept re-arming past the bound");
      }
      const due = [];
      for (let i = 0; i < queue.length; i++) {
        if (queue[i]) {
          due.push(queue[i]);
          queue[i] = null;
        }
      }
      if (due.length === 0) return;
      for (const fn of due) fn();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { timers, fireAll };
}

test("poller: a waiting window re-polls a bounded number of times, then stops", async () => {
  let nowMs = 1000;
  let fetchCalls = 0;
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => {
      fetchCalls++;
      // resetsAt stays in the past: the provider never publishes replacements,
      // which is the idle-user case the bound exists for.
      return { windows: [{ kind: "session", label: "s", pct: 78, resetsAt: 500 }] };
    },
  });
  const { timers, fireAll } = makeFakeRetryTimers();
  const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs, timers });

  await poller.tick(); // retry 1 armed
  assert.equal(fetchCalls, 1);

  // Each armed retry is itself a tick that arms the next, up to the cap of 3.
  await fireAll();
  assert.equal(fetchCalls, 4, "the initial tick plus exactly MAX_STALE_RETRIES re-polls");

  await fireAll(); // nothing is armed anymore — fireAll is a no-op
  assert.equal(fetchCalls, 4, "the budget is spent — no further re-poll while it stays stale");
});

test("poller: the retry budget re-arms once the window stops waiting", async () => {
  let nowMs = 1000;
  let fetchCalls = 0;
  let resetsAt = 500; // in the past → waiting
  const adapter = makeAdapter("a", {
    detect: async () => true,
    fetch: async () => {
      fetchCalls++;
      return { windows: [{ kind: "session", label: "s", pct: 78, resetsAt }] };
    },
  });
  const { timers, fireAll } = makeFakeRetryTimers();
  const poller = createUsagePoller({ adapters: [adapter], now: () => nowMs, timers });

  await poller.tick();
  await fireAll();
  const spent = fetchCalls;
  assert.ok(spent >= 2, "budget was used while waiting");

  resetsAt = 99999; // provider published the new window
  await poller.tick();
  await fireAll(); // a non-stale tick clears any armed retry and re-arms nothing
  const afterFresh = fetchCalls;

  resetsAt = 500; // a later boundary
  await poller.tick();
  await fireAll();
  assert.ok(fetchCalls > afterFresh + 1, "a fresh boundary gets a fresh retry budget");
});

// ----------------------------------------------------------------------------
// listLiveSnapshots — read the RUNNING server's poller cache over usage:list
// ----------------------------------------------------------------------------

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function fakeAuthFile({ box_token = "tok123" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "usage-live-"));
  const path = join(dir, "auth.json");
  writeFileSync(path, JSON.stringify({ box_id: "box1", ...(box_token ? { box_token } : {}) }));
  return { dir, path };
}

function snap(overrides = {}) {
  return {
    provider: "claude",
    providerIDs: ["anthropic"],
    kind: "subscription",
    windows: [{ kind: "weekly", label: "5h", pct: 42 }],
    fetchedAt: 1000,
    ...overrides,
  };
}

test("listLiveSnapshots: returns the server's polled snapshots from usage:list", async () => {
  const { dir, path } = fakeAuthFile();
  try {
    const expected = [snap()];
    const out = await listLiveSnapshots({
      authPath: path,
      baseUrl: "http://127.0.0.1:8787",
      fetchImpl: async (url, init) => {
        assert.match(url, /\/rpc\/usage%3Alist$/);
        assert.equal(init.method, "POST");
        assert.equal(init.headers.authorization, "Bearer tok123");
        return fakeResponse(200, { result: expected });
      },
    });
    assert.deepEqual(out, expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listLiveSnapshots: returns [] when no box_token is present", async () => {
  const { dir, path } = fakeAuthFile({ box_token: null });
  try {
    let called = false;
    const out = await listLiveSnapshots({
      authPath: path,
      fetchImpl: async () => {
        called = true;
        return fakeResponse(200, { result: [] });
      },
    });
    assert.deepEqual(out, []);
    assert.equal(called, false, "no fetch when there is no token");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listLiveSnapshots: returns [] on a non-2xx response", async () => {
  const { dir, path } = fakeAuthFile();
  try {
    const out = await listLiveSnapshots({
      authPath: path,
      fetchImpl: async () => fakeResponse(401, { error: "nope" }),
    });
    assert.deepEqual(out, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listLiveSnapshots: returns [] when the result is not an array", async () => {
  const { dir, path } = fakeAuthFile();
  try {
    const out = await listLiveSnapshots({
      authPath: path,
      fetchImpl: async () => fakeResponse(200, { result: { not: "an array" } }),
    });
    assert.deepEqual(out, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listLiveSnapshots: never throws — a rejected fetch returns []", async () => {
  const { dir, path } = fakeAuthFile();
  try {
    const out = await listLiveSnapshots({
      authPath: path,
      fetchImpl: async () => {
        throw new Error("server down");
      },
    });
    assert.deepEqual(out, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ----------------------------------------------------------------------------
// WS09 SF-M18 — every window the poller publishes carries the box-computed
// `tone`, in the caches AND in the live `usage.updated` frame.
// ----------------------------------------------------------------------------

test("poller decorates windows with `tone`: caches, seat caches and the published frame agree across ticks", async () => {
  let pct = 10;
  const adapter = makeAdapter("on", {
    detect: async () => true,
    fetch: async () => ({ windows: [{ kind: "session", label: "5h", pct }, { kind: "weekly", label: "Weekly", pct: pct + 5 }] }),
  });
  const published = [];
  const observed = [];
  const poller = createUsagePoller({
    adapters: [adapter],
    now: () => 1000,
    publish: (evt) => published.push(evt),
    observe: (results, seatResults) => observed.push([results, seatResults]),
  });
  await poller.tick();
  assert.deepEqual(poller.snapshots[0].windows.map((w) => w.tone), ["under", "under"]);
  assert.deepEqual(published[0].payload.snapshots[0].windows.map((w) => w.tone), ["under", "under"]);

  pct = 95;
  await poller.tick();
  assert.equal(published.length, 2);
  assert.deepEqual(published[1].payload.snapshots[0].windows.map((w) => [w.pct, w.tone]), [[95, "danger"], [100, "over"]]);
  assert.deepEqual(poller.snapshots[0].windows.map((w) => w.tone), ["danger", "over"]);
  assert.deepEqual(observed[1][0][0].windows.map((w) => w.tone), ["danger", "over"], "observe sees the decorated arrays");
  assert.ok(Array.isArray(published[1].payload.seatSnapshots));
  assert.deepEqual(poller.seatSnapshots, published[1].payload.seatSnapshots);
});
