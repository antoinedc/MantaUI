import { describe, it, expect } from "vitest";
import { chooseModel, modelUsability, incumbentStillEligible, describeDecision, AGENT_TIER, quotaScarcity, SCARCE_RESET_HORIZON_MS, type RoutingServices } from "./modelRouter.mjs";
import { endpointKey } from "./endpointKey.mjs";
import { tierRank } from "./modelGuide.mjs";
import { AGENT_FLOOR_SCORE } from "./modelQuality.mjs";
import { RESET_RAMP_MS, marginalCost, applicableLiveWindows } from "./marginalCost.mjs";
// Per standing rule 9, candidates below are built with the REAL normaliser,
// not a hand-written fixture — a fixture that disagreed with production is how
// these defects survived a green suite. The services context is likewise built
// through the REAL box-side assembly (buildRoutingServices) so the
// declared-catalogId behaviour of catalogEntryFor is the shipped one.
// The two server .mjs modules have no bundled type declarations (they are
// consumed from node:test .test.mjs). The seams below are exercised through
// the real modules — the fixtures are deliberately not hand-typed.
// The tests import real server .mjs (normaliser, services wiring, adapters) so
// fixtures and account shapes cannot quietly disagree with production (BET-1269
// standing rule 9). Those modules have no bundled .d.mts, hence the directives.
// @ts-expect-error — server .mjs has no bundled declarations.
import { _normalizeProviderModel } from "../server/opencode.mjs";
// @ts-expect-error — server .mjs has no bundled declarations.
import { buildRoutingServices, accountsFromSnapshots } from "../server/routingServices.mjs";
// @ts-expect-error — server .mjs has no bundled declarations.
import { claudeAdapter } from "../server/usageAdapters/claude.mjs";
// @ts-expect-error — server .mjs has no bundled declarations.
import { codexAdapter } from "../server/usageAdapters/codex.mjs";
// @ts-expect-error — server .mjs has no bundled declarations.
import { opencodeGoAdapter } from "../server/usageAdapters/opencodeGo.mjs";

// A catalogue entry field that forces a precise, known quality score so tests
// control the tier band deterministically. qualityScore's benchmark path wins
// over the family seed; the identity percentile is the score itself.
const CHECK = { name: "SWE-Bench Verified", score: 0.5 };

const TIER_SCORE: Record<string, number> = { fast: 0.25, balanced: 0.55, deep: 0.85 };

type EndpointOver = Record<string, unknown> & {
  providerID?: string;
  tier?: string;
  score?: number;
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  capabilities?: { toolcall?: boolean; input?: Array<string> | Record<string, boolean> };
};
type Endpoint = Record<string, unknown>;

// The intended benchmark quality per endpoint, keyed by endpointKey. Quality
// is a catalogue SERVICE input (the benchmark a given model posts), never a
// field on the candidate — so it lives here, looked up from the normalised
// candidate's providerID/id exactly as production's catalogue lookup does,
// instead of being hand-stamped onto the candidate object.
const SCORES = new Map<string, number>();

// Build one candidate through the real normaliser fed a raw `/provider`
// payload, so a fixture can never quietly disagree with what the box produces.
function endpoint(id: string, over: EndpointOver = {}): Endpoint {
  const { providerID = "p", tier = "balanced", score, cost, capabilities, ...rest } = over;
  const key = `${providerID}/${id}`;
  SCORES.set(key, score ?? TIER_SCORE[tier]);
  const raw = {
    id,
    status: "active",
    cost: cost
      ? { input: cost.input, output: cost.output, cache: { read: cost.cacheRead, write: cost.cacheWrite } }
      : { input: 1, output: 2, cache: { read: 0.5, write: 0.5 } },
    capabilities: { toolcall: true, input: ["image", "pdf"], ...capabilities },
    ...rest,
  };
  const m = _normalizeProviderModel(providerID, id, raw);
  if (!m) throw new Error(`candidate ${providerID}/${id} failed to normalise`);
  return m;
}

function defaultDeclared(catalog: Endpoint[]): Record<string, { catalogId: string }> {
  return Object.fromEntries(catalog.map((c) => [endpointKey(c), { catalogId: String(c.id) }]));
}

type RouteOpts = {
  catalog: Endpoint[];
  policy?: Record<string, unknown>;
  intent?: Record<string, unknown>;
  services?: Record<string, unknown>;
  nowMs?: number;
};

function route({ catalog, policy, intent = {}, services: extra = {}, nowMs = 0 }: RouteOpts) {
  const services: RoutingServices = {
    catalogEntryFor: (c: any) => ({ benchmarks: [{ ...CHECK, score: SCORES.get(endpointKey(c)) ?? CHECK.score }] }),
    qualityField: { benchmarkPercentile: (_n: string, s: any) => s },
    declared: defaultDeclared(catalog),
    accounts: {},
    health: {},
    telemetry: {},
    ...(extra as RoutingServices),
  };
  return chooseModel({
    intent: { kind: "start", agent: "general", ...intent },
    catalog,
    policy,
    nowMs,
    services,
  });
}

const keyOf = endpointKey;

// A fetch-shaped Response for the real adapters — never the network.
function fakeRes(status: number, body: unknown) {
  return { ok: status < 300, status, headers: { get: () => null }, json: async () => body };
}

async function claudeSnapshot(body: unknown) {
  return claudeAdapter.fetch({
    readCredentials: async () => ({ accessToken: "x" }),
    fetchImpl: async () => fakeRes(200, body),
  });
}

async function codexSnapshot(body: unknown) {
  return codexAdapter.fetch({
    readToken: async () => "x",
    fetchImpl: async () => fakeRes(200, body),
    now: () => 0,
  });
}

// The real adapters' fetch() does not carry providerIDs — the usage poller adds
// them from adapter.providerIDs. Mirror that so accountsFromSnapshots keys by
// opencode providerID exactly as production does.
function accountFor(adapter: { providerIDs: string[] }, snapshot: Record<string, unknown>) {
  return accountsFromSnapshots([{ ...snapshot, providerIDs: adapter.providerIDs }] as any);
}

// Real services for a catalogue-driven scenario: reference prices, benchmarks,
// accounts and a ledger mix all built through buildRoutingServices.
async function catalogueServices(opts: {
  declaredModels: Record<string, unknown>;
  entries: Record<string, unknown>;
  endpoints: Array<Record<string, unknown>>;
  snapshots?: Array<Record<string, unknown>>;
  endpointSummary?: () => Promise<Record<string, unknown>>;
}) {
  return (await buildRoutingServices(
    { modelRouting: { preset: "balanced", declaredModels: opts.declaredModels } },
    {
      catalogIndex: {
        lookupModel: (id: string) => (opts.entries[id] ? opts.entries[id] : null),
        matchModel: () => ({ kind: "none", candidates: [] }),
        allModels: () => Object.values(opts.entries),
      },
      endpoints: opts.endpoints as any,
      snapshots: (opts.snapshots as any) ?? [],
      providerHealthState: () => undefined,
      endpointSummary: opts.endpointSummary ?? (async () => ({})),
    },
  )) as RoutingServices;
}

describe("AGENT_TIER", () => {
  it("exposes the tier table read by the renderer", () => {
    expect(AGENT_TIER.balanced.general).toBe("balanced");
    expect(AGENT_TIER.economy.general).toBe("fast");
  });
});

// BET-1535 Block 3: the shared "sole candidate, health-excluded" route input —
// the minimal scenario where health is why nothing survives (rule 3). Reused by
// the trace test and the verdict test.
const soleExcludedRoute = (over: Record<string, unknown> = {}) => ({
  catalog: [endpoint("dead", { providerID: "p" })],
  policy: { preset: "balanced" },
  intent: { incumbent: endpoint("m", { providerID: "a" }) },
  // A still-hard drop (provider out of credit) — status no longer excludes
  // a model (BET-1267 3d), so "nothing survives" must come from a real
  // per-turn constraint.
  services: { health: { p: "out-of-credit" } },
  ...over,
});

// BET-1535 Block 3: the shared below-floor build scenario — every endpoint
// scores 0.25 under build's 0.4 floor, so the band is empty and the incumbent's
// health decides between rule 2 (excluded) and rule 4 (today's behaviour).
const belowFloorBuildRoute = (health?: Record<string, string>) => ({
  catalog: [endpoint("low2", { providerID: "q", tier: "fast", score: 0.25 })],
  policy: { preset: "balanced" },
  intent: { agent: "build", incumbent: endpoint("low", { providerID: "p", tier: "fast", score: 0.25 }) },
  ...(health ? { services: { health } } : {}),
});

describe("chooseModel — off-path and invariants", () => {
  it("returns the incumbent by reference when routing is not activated", () => {
    const incumbent = endpoint("m", { providerID: "a" });
    const res = route({ catalog: [endpoint("other")], policy: {}, intent: { incumbent } });
    expect(res.model).toBe(incumbent);
    expect(res.changed).toBe(false);
    expect(res.reason).toBe("routing not activated for this conversation");
  });

  it("never routes mid-exchange", () => {
    const incumbent = endpoint("m", { providerID: "a" });
    const cheap = endpoint("other", { tier: "fast" });
    const res = route({
      catalog: [incumbent, cheap],
      policy: { preset: "performance" },
      intent: { kind: "mid-exchange", incumbent },
    });
    expect(res.model).toBe(incumbent);
    expect(res.changed).toBe(false);
    expect(res.reason).toBe("mid-exchange switching is disabled");
  });

  it("no-healthy-endpoint verdict carries the full trace (BET-1535)", () => {
    const res = route(soleExcludedRoute());
    // BET-1535 (S3) rule 3: the sole candidate was killed only by health, so
    // the verdict is typed — but the trace still records the assessment pass.
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).model).toBeUndefined();
    expect(res.changed).toBe(false);
    expect(res.reason).toContain("no healthy general endpoint available");
    expect(res.trace.considered).toBe(1);
    expect(res.trace.dropped).toEqual([{ stage: "capable", reason: "out-of-credit", n: 1 }]);
    expect(res.trace.winner).toBeNull();
  });

  it("no-healthy-endpoint verdict names WHY each excluded key is excluded (BET-1537 W9)", () => {
    // Both layers refuse: the provider facade (account) AND the endpoint
    // register (rate-limited) — the structured why carries both raw states.
    const res = route(
      soleExcludedRoute({
        services: { health: { p: "out-of-credit" }, endpointHealth: { "p/dead": "rate-limited" } },
      }),
    );
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).excluded).toContain("p/dead");
    expect((res as any).excludedWhy["p/dead"]).toEqual({
      endpoint: "rate-limited",
      provider: "out-of-credit",
    });
    // The incumbent ("a/m") has no health entry on either layer — it is NOT
    // excluded and carries no why.
    expect((res as any).excluded).toEqual(["p/dead"]);
    // Selected verdicts carry no why.
    const ok = route({
      catalog: [endpoint("haiku-4", { tier: "fast" })],
      policy: { preset: "balanced" },
      intent: { incumbent: endpoint("m", { providerID: "a" }) },
    });
    expect((ok as any).excludedWhy).toBeUndefined();
  });

  it("REGRESSION: routing activates from a preset alone (BET-1251)", () => {
    const cheap = endpoint("haiku-4", { tier: "fast" });
    const balanced = endpoint("sonnet-4", { tier: "balanced" });
    const res = route({
      catalog: [cheap, balanced],
      policy: { preset: "economy" },
      intent: { incumbent: endpoint("opus-4", { providerID: "a" }) },
    });
    expect(res.model?.id).toBe("sonnet-4");
    expect(res.changed).toBe(true);
  });
});

describe("chooseModel — hard stages (eligibility, capability, health)", () => {
  it("honours the agent floor under economy (general raised fast -> balanced)", () => {
    expect(AGENT_FLOOR_SCORE.general).toBe(0.4);
    expect(AGENT_TIER.economy.general).toBe("fast");
    const fast = endpoint("haiku-4", { tier: "fast" });
    const balanced = endpoint("sonnet-4", { tier: "balanced" });
    const res = route({ catalog: [balanced, fast], policy: { preset: "economy" } });
    if (tierRank(AGENT_TIER.economy.general) < tierRank("balanced")) {
      // floor must win: a fast model exists but the lower bound is balanced
      expect(res.model?.id).toBe("sonnet-4");
    }
    expect(res.model).toBeTruthy();
  });

  it("endpoints do not merge — two providers of one model are two candidates", () => {
    const dear = endpoint("m", { providerID: "a" });
    const cheap = endpoint("m", { providerID: "b", cost: { input: 0.1, output: 0.1, cacheRead: 0.05, cacheWrite: 0.05 } });
    const res = route({ catalog: [dear, cheap], policy: { preset: "balanced" } });
    expect(res.model?.providerID).toBe("b");
    expect((res.alternatives ?? []).some((x) => keyOf(x) === keyOf(dear))).toBe(true);
  });

  it("cheaper blended price wins between two endpoints of the same model", () => {
    const a = endpoint("m", { providerID: "a", cost: { input: 1, output: 1, cacheRead: 0.5, cacheWrite: 0.5 } });
    const b = endpoint("m", { providerID: "b", cost: { input: 5, output: 5, cacheRead: 2.5, cacheWrite: 2.5 } });
    const res = route({ catalog: [b, a], policy: { preset: "balanced" } });
    expect(res.model?.providerID).toBe("a");
  });

  it("the cache case: identical input/output, the caching endpoint wins", () => {
    const caching = endpoint("m", { providerID: "a", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
    const noCache = endpoint("m", { providerID: "b", cost: { input: 1, output: 1 } });
    const res = route({
      catalog: [noCache, caching],
      policy: { preset: "balanced" },
      services: { declared: { ...defaultDeclared([caching, noCache]), "b/m": { catalogId: "m", caches: true } } },
    });
    expect(res.model?.providerID).toBe("a");
  });

  it("tool filter fires: a tool-requiring intent drops toolcall:false", () => {
    const good = endpoint("m", { providerID: "a", capabilities: { toolcall: true, input: { image: true, pdf: true } } });
    const bad = endpoint("m", { providerID: "b", capabilities: { toolcall: false, input: { image: true, pdf: true } } });
    const res = route({
      catalog: [bad, good],
      policy: { preset: "balanced" },
      intent: { needs: { tools: true } },
    });
    expect(res.model?.providerID).toBe("a");
    expect((res.alternatives ?? []).find((x) => keyOf(x) === keyOf(bad))).toBeUndefined();
  });

  it("modality: an image-carrying turn drops an endpoint that cannot take images", () => {
    const good = endpoint("m", { providerID: "a" });
    const noImg = endpoint("m", { providerID: "b", capabilities: { toolcall: true, input: { image: false, pdf: true } } });
    const res = route({
      catalog: [noImg, good],
      policy: { preset: "balanced" },
      intent: { needs: { image: true } },
    });
    expect(res.model?.providerID).toBe("a");
  });

  it("unidentifiable excluded: autoEligibility false is never chosen", () => {
    const known = endpoint("known");
    const opaque = endpoint("opaque", { providerID: "q" });
    // `opaque` is deliberately NOT declared, so its identity is unknown.
    const res = route({
      catalog: [opaque, known],
      policy: { preset: "balanced" },
      services: { declared: defaultDeclared([known]) },
    });
    expect(res.model?.id).toBe("known");
  });

  it("no-healthy-endpoint: an out-of-credit provider is unselectable even when sole candidate (BET-1535)", () => {
    const only = endpoint("m", { providerID: "a" });
    const incumbent = endpoint("inc", { providerID: "x" });
    const res = route({
      catalog: [only],
      policy: { preset: "balanced" },
      services: { health: { a: "out-of-credit" } },
      intent: { incumbent },
    });
    // BET-1535 (S3) rule 3: the sole candidate was killed ONLY by health, so
    // health is why there is nothing — the verdict is typed and no model is
    // handed back (the healthy incumbent x/inc was the old fail-open answer).
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).model).toBeUndefined();
    expect((res as any).excluded).toEqual(["a/m"]);
    expect(res.reason).toContain("no healthy general endpoint available");
  });

  it("no-healthy-endpoint: rate-limited is also excluded as a hard constraint (BET-1535)", () => {
    const only = endpoint("m", { providerID: "a" });
    const incumbent = endpoint("inc", { providerID: "x" });
    const res = route({
      catalog: [only],
      policy: { preset: "balanced" },
      services: { health: { a: "rate-limited" } },
      intent: { incumbent },
    });
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).excluded).toEqual(["a/m"]);
    expect(res.reason).toContain("no healthy general endpoint available");
  });
});

describe("chooseModel — soft ordering (stage 3)", () => {
  it("reliability outranks price within a model: a penalised endpoint loses to a dearer reliable one", () => {
    const reliable = endpoint("m", { providerID: "a", cost: { input: 10, output: 10, cacheRead: 5, cacheWrite: 5 } });
    const unreliable = endpoint("m", { providerID: "b", cost: { input: 1, output: 1, cacheRead: 0.5, cacheWrite: 0.5 } });
    const res = route({
      catalog: [unreliable, reliable],
      policy: { preset: "balanced" },
      services: {
        reliability: {
          samples: { "b/m": { requests: 30, errored: 15, rate: 0.5 } },
          baseline: { m: { rate: 0.1, n: 100 } },
        },
      },
    });
    expect(res.model?.providerID).toBe("a");
  });

  it("below the sample floor no penalty applies and cost decides", () => {
    const reliable = endpoint("m", { providerID: "a", cost: { input: 10, output: 10, cacheRead: 5, cacheWrite: 5 } });
    const cheap = endpoint("m", { providerID: "b", cost: { input: 1, output: 1, cacheRead: 0.5, cacheWrite: 0.5 } });
    const res = route({
      catalog: [cheap, reliable],
      policy: { preset: "balanced" },
      services: {
        reliability: {
          samples: { "b/m": { requests: 3, errored: 3, rate: 1 } },
          baseline: { m: { rate: 0.1, n: 100 } },
        },
      },
    });
    expect(res.model?.providerID).toBe("b");
  });

  it("ties are defined: identical cost yields the same winner across runs and shuffles", () => {
    const a = endpoint("m", { providerID: "a" });
    const b = endpoint("m", { providerID: "b" });
    const base = route({ catalog: [a, b], policy: { preset: "balanced" } });
    for (let i = 0; i < 40; i++) {
      const shuffled = [a, b].sort(() => Math.random() - 0.5);
      const res = route({ catalog: shuffled, policy: { preset: "balanced" } });
      expect(keyOf(res.model)).toBe(keyOf(base.model));
    }
    expect(keyOf(base.model)).toBe("a/m"); // full key is the last, deterministic tiebreak
  });

  it("is deterministic across 100 shuffles of the catalog", () => {
    const catalog = [
      endpoint("sonnet-4", { tier: "balanced" }),
      endpoint("gpt-4o", { tier: "balanced" }),
      endpoint("gpt-5", { tier: "balanced" }),
      endpoint("haiku-4", { tier: "fast" }),
    ];
    const incumbent = endpoint("sonnet-4", { providerID: "a" });
    const base = route({ catalog, policy: { preset: "balanced" }, intent: { incumbent } });
    for (let i = 0; i < 100; i++) {
      const shuffled = [...catalog].sort(() => Math.random() - 0.5);
      const res = route({ catalog: shuffled, policy: { preset: "balanced" }, intent: { incumbent } });
      expect(keyOf(res.model)).toBe(keyOf(base.model));
    }
  });

  it("partitions by model: a cheaper weaker model never displaces a stronger one under balanced", () => {
    const strong = endpoint("strong", { tier: "balanced", score: 0.6, providerID: "a", cost: { input: 100, output: 100, cacheRead: 50, cacheWrite: 50 } });
    const weak = endpoint("weak", { tier: "balanced", score: 0.45, providerID: "b", cost: { input: 1, output: 1, cacheRead: 0.5, cacheWrite: 0.5 } });
    const res = route({ catalog: [weak, strong], policy: { preset: "balanced" } });
    expect(res.model?.id).toBe("strong");
  });

  it("under economy the partition is flattened: the cheaper weaker model wins, and the reason says so", () => {
    const strong = endpoint("strong", { tier: "balanced", score: 0.6, providerID: "a", cost: { input: 100, output: 100, cacheRead: 50, cacheWrite: 50 } });
    const weak = endpoint("weak", { tier: "balanced", score: 0.45, providerID: "b", cost: { input: 1, output: 1, cacheRead: 0.5, cacheWrite: 0.5 } });
    const res = route({ catalog: [weak, strong], policy: { preset: "economy" } });
    expect(res.model?.id).toBe("weak");
    expect(res.reason.toLowerCase()).toContain("economy");
  });

  it("widening: an empty target band widens one band, never below the floor", () => {
    // general's floor is balanced; only a deep model is available -> widen up to deep.
    const deep = endpoint("deep", { tier: "deep", providerID: "a" });
    const res = route({ catalog: [deep], policy: { preset: "balanced" } });
    expect(res.model?.id).toBe("deep");
  });

  it("soft never empties: even when every endpoint is penalised, a winner is still returned", () => {
    const a = endpoint("m", { providerID: "a" });
    const b = endpoint("m", { providerID: "b" });
    const res = route({
      catalog: [a, b],
      policy: { preset: "balanced" },
      services: {
        reliability: {
          samples: { "a/m": { requests: 30, errored: 30, rate: 1 }, "b/m": { requests: 30, errored: 30, rate: 1 } },
          baseline: { m: { rate: 0.1, n: 100 } },
        },
      },
    });
    expect(res.model).toBeTruthy();
    expect(["a", "b"]).toContain(res.model?.providerID);
  });

  it("7d: a measured-reliable endpoint beats an unmeasured one at identical cost", () => {
    // Provider ids are chosen OPPOSITE the rank order so a main-branch key
    // tie-break would pick the wrong one — this test fails on main where an
    // unmeasured endpoint was treated as good (identical to measured).
    const measured = endpoint("m", { providerID: "z" });
    const unmeasured = endpoint("m", { providerID: "a" });
    const res = route({
      catalog: [unmeasured, measured],
      policy: { preset: "balanced" },
      services: {
        reliability: {
          samples: { "z/m": { requests: 50, errored: 5, rate: 0.1 } },
          baseline: { m: { rate: 0.1, n: 1000 } },
        },
      },
    });
    expect(res.model?.providerID).toBe("z");
  });

  it("7d: an unmeasured endpoint beats a deranked one", () => {
    const unmeasured = endpoint("m", { providerID: "a" });
    const deranked = endpoint("m", { providerID: "y" });
    const res = route({
      catalog: [deranked, unmeasured],
      policy: { preset: "balanced" },
      services: {
        reliability: {
          samples: { "y/m": { requests: 50, errored: 25, rate: 0.5 } },
          baseline: { m: { rate: 0.1, n: 1000 } },
        },
      },
    });
    expect(res.model?.providerID).toBe("a");
  });

  it("two endpoints differing only in p50TokensPerSec are ordered by it", () => {
    const fast = endpoint("m", { providerID: "a" });
    const slow = endpoint("m", { providerID: "z" });
    const res = route({
      catalog: [slow, fast],
      policy: { preset: "balanced" },
      services: {
        telemetry: { "a/m": { tokensPerSec: 100 }, "z/m": { tokensPerSec: 40 } },
      },
    });
    expect(res.model?.providerID).toBe("a");
  });

  it("7e: two endpoints differing only in p90TokensPerSec are ordered by it (throughput p50 ties)", () => {
    // Keys tilt the other way so a main-branch tie-break (which discarded the
    // p90 throughput) would pick the slower endpoint — fails on main, fixed here.
    const fast = endpoint("m", { providerID: "z" });
    const slow = endpoint("m", { providerID: "a" });
    const res = route({
      catalog: [slow, fast],
      policy: { preset: "balanced" },
      services: {
        telemetry: {
          "z/m": { tokensPerSec: 100, p90TokensPerSec: 90 },
          "a/m": { tokensPerSec: 100, p90TokensPerSec: 60 },
        },
      },
    });
    expect(res.model?.providerID).toBe("z");
  });
});

describe("chooseModel — return shape", () => {
  it("alternatives are capped at 3 same-tier runners-up, ordered", () => {
    const a = endpoint("m", { providerID: "a", cost: { input: 1, output: 1, cacheRead: 0.5, cacheWrite: 0.5 } });
    const b = endpoint("m", { providerID: "b", cost: { input: 2, output: 2, cacheRead: 1, cacheWrite: 1 } });
    const c = endpoint("m", { providerID: "c", cost: { input: 3, output: 3, cacheRead: 1.5, cacheWrite: 1.5 } });
    const d = endpoint("m", { providerID: "d", cost: { input: 4, output: 4, cacheRead: 2, cacheWrite: 2 } });
    const e = endpoint("m", { providerID: "e", cost: { input: 5, output: 5, cacheRead: 2.5, cacheWrite: 2.5 } });
    const res = route({ catalog: [a, b, c, d, e], policy: { preset: "balanced" } });
    expect(res.model?.providerID).toBe("a");
    expect((res.alternatives ?? []).map((x) => x.providerID)).toEqual(["b", "c", "d"]);
  });
});

describe("chooseModel — decision trace (BET-1265)", () => {
  it("on a winner, reports what it actually used: quality basis, cost, mix, reliability, telemetry", () => {
    const a = endpoint("sonnet", { providerID: "p", tier: "balanced" });
    const b = endpoint("haiku", { providerID: "p", tier: "fast" });
    const res = route({
      catalog: [a, b],
      policy: { preset: "balanced" },
      intent: { incumbent: endpoint("opus", { providerID: "p" }), contextTokens: 0, needs: { tools: true } },
      services: { telemetry: { "p/sonnet": { p50Ms: 120, p90Ms: 300, tokensPerSec: 80 } } },
    });
    expect(res.model?.id).toBe("sonnet");
    expect(res.trace.considered).toBe(2);
    expect(res.trace.dropped).toEqual([]);
    expect(res.trace.intent).toEqual({ contextTokens: 0, needs: { tools: true } });
    expect(res.trace.target.widened).toBe(false);
    const w = res.trace.winner!;
    expect(typeof w.quality.score).toBe("number");
    expect(["benchmark", "family", "structural"]).toContain(w.quality.basis);
    expect(w.quality.known).toBe(true);
    expect(typeof w.cost.value).toBe("number");
    expect(w.cost.mixSource).toBe("default");
    expect(w.cost.reference).toBe("absent");
    expect(w.reliability).toBe("unmeasured");
    expect(w.telemetry).toEqual({ p50Ms: 120, p90Ms: 300, tokensPerSec: 80 });
  });

  it("measured telemetry is read, with per-field null fallback when absent", () => {
    const res = route({
      catalog: [endpoint("m", { tier: "balanced" })],
      policy: { preset: "balanced" },
      services: { telemetry: { "p/m": { tokensPerSec: 40 } } },
    });
    const w = res.trace.winner!;
    expect(w.telemetry).toEqual({ p50Ms: null, p90Ms: null, tokensPerSec: 40 });
  });

  it("intent echoes the caller's contextTokens and needs verbatim", () => {
    const res = route({
      catalog: [endpoint("m", { tier: "balanced" })],
      policy: { preset: "balanced" },
      intent: { contextTokens: 0, needs: {} },
    });
    expect(res.trace.intent).toEqual({ contextTokens: 0, needs: {} });
  });

  it("no-survivor: typed no-healthy-endpoint verdict, no model, dropped names every stage/reason pair with counts (BET-1535)", () => {
    // Three candidates dropped for three still-hard reasons: out-of-credit
    // (health), unknown identity, and no tool-calling. Status no longer drops
    // a model (BET-1267 3d), so no "no active model" here.
    const credit = endpoint("credit", { providerID: "p" });
    const opaque = endpoint("opaque", { providerID: "q" });
    const toolLess = endpoint("tool", { providerID: "p", capabilities: { toolcall: false, input: { image: true, pdf: true } } });
    const incumbent = endpoint("inc", { providerID: "x" });
    const res = route({
      catalog: [credit, opaque, toolLess],
      policy: { preset: "balanced" },
      intent: { incumbent, contextTokens: 0, needs: { tools: true } },
      services: { declared: defaultDeclared([credit, toolLess]), health: { p: "out-of-credit" } },
    });
    // BET-1535 (S3) rule 3: `credit` was killed ONLY by health — health is why
    // there is nothing, so the verdict is typed and the healthy-but-unroutable
    // incumbent is no longer silently handed back.
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).model).toBeUndefined();
    expect((res as any).excluded).toEqual(["p/credit"]);
    expect(res.trace.winner).toBeNull();
    expect(res.trace.considered).toBe(3);
    expect(res.trace.dropped).toHaveLength(3);
    expect(res.trace.dropped).toEqual(
      expect.arrayContaining([
        { stage: "capable", reason: "out-of-credit", n: 1 },
        { stage: "eligible", reason: "identity", n: 1 },
        { stage: "capable", reason: "tool calling", n: 1 },
      ]),
    );
    expect(res.trace.intent).toEqual({ contextTokens: 0, needs: { tools: true } });
  });
});

describe("chooseModel — judge the resolved endpoint, not the provider's raw claims (BET-1268)", () => {
  // The two false "claims" modelIdentity exists to refute: an empty cost bag
  // and a context limit of 0. A provider reporting these is not saying
  // "unknown" — it is guessing, and both guesses are wrong.
  const HALLUCINATING = { cost: {}, limit: { context: 0 } };

  // The catalogue's real facts for the model the user declares this endpoint
  // to be.
  const DECLARED = {
    id: "declared-sonnet",
    family: "sonnet",
    limit: { context: 262000 },
    benchmarks: [{ name: "SWE-Bench Verified", score: 0.85 }],
  };
  // The entry a fuzzy match on an opaque endpoint id would WRONGLY resolve to.
  const FUZZY = { id: "fuzzy", family: "haiku", limit: { context: 128000 } };

  const matchModel = (id: string) =>
    id === "fuzzyable"
      ? { kind: "exact", candidates: [FUZZY] }
      : { kind: "none", candidates: [] };

  async   function realServices(declaredModels: Record<string, unknown>): Promise<RoutingServices> {
    return (await buildRoutingServices(
      { modelRouting: { preset: "balanced", declaredModels } },
      {
        catalogIndex: {
          lookupModel: (id: string) => (id === "declared-sonnet" ? DECLARED : null),
          matchModel,
          allModels: () => [DECLARED],
        },
        endpoints: [{ providerID: "p", id: "declared-sonnet" }],
        snapshots: [],
        providerHealthState: () => undefined,
        endpointSummary: async () => ({}),
      },
    )) as RoutingServices;
  }

  // BET-1535 Block 3: the shared declared-price scenario — real services, the
  // hallucinating provider, and a declared catalogue entry priced input 2 / output 8.
  async function declaredSonnetRoute() {
    const services = await realServices({
      "p/declared-sonnet": { catalogId: "declared-sonnet", price: { input: 2, output: 8 }, caches: false },
    });
    const candidate = _normalizeProviderModel("p", "declared-sonnet", HALLUCINATING)!;
    return chooseModel({
      intent: { kind: "start", agent: "general", needs: {}, contextTokens: 150000 },
      catalog: [candidate],
      policy: { preset: "balanced" },
      services,
    });
  }

  it("1. the catalogue's real context limit reaches the headroom filter — a conversation that fits 262k is not dropped", async () => {
    const res = await declaredSonnetRoute();
    // The provider claimed `context: 0`; the catalogue's 262k is what governs.
    // 150k tokens fit 262k, so the endpoint survives — it is not dropped for
    // "context headroom".
    expect(res.model).not.toBeNull();
    expect(res.model?.id).toBe("declared-sonnet");
    expect(res.trace.dropped.find((d) => d.reason === "context headroom")).toBeUndefined();
  });

  it("2. a declared price reaches the cost — trace.winner.cost.value reflects it, not 0", async () => {
    const res = await declaredSonnetRoute();
    const w = res.trace.winner!;
    expect(w).not.toBeNull();
    // input 2 / output 8, missing cache rates bill at the input rate under the
    // default mix: 2*0.08 + 8*0.05 + 2*0.8 + 2*0.07 = 2.30.
    expect(w.cost.value).toBeGreaterThan(0);
    expect(w.cost.value).toBeCloseTo(2.3, 9);
  });

  it("3. a declared catalogId wins over a fuzzy match — quality comes from the declared entry", async () => {
    const services = await realServices({
      // `fuzzyable` WOULD fuzzy-match to the haiku entry, but the user declared
      // it is really the sonnet model.
      "p/fuzzyable": { catalogId: "declared-sonnet", price: { input: 2, output: 8 }, caches: false },
    });
    const candidate = _normalizeProviderModel("p", "fuzzyable", HALLUCINATING)!;
    const res = chooseModel({
      intent: { kind: "start", agent: "general", needs: {}, contextTokens: 1000 },
      catalog: [candidate],
      policy: { preset: "balanced" },
      services,
    });
    const w = res.trace.winner!;
    expect(w).not.toBeNull();
    // The declared catalogue entry carries the benchmark; the fuzzy haiku entry
    // has none (it would place the endpoint by family instead).
    expect(w.quality.basis).toBe("benchmark");
    expect(w.quality.known).toBe(true);
  });
});

describe("chooseModel — the cost stage (BET-1269): measured mix, catalogue reference, subscription pricing", () => {
  // --- Test 2: mix is measured ---------------------------------------------
  // Two endpoints, identical capability (same model, same band), differing only
  // in cache discount. Under a cache-heavy MEASURED mix the caching endpoint
  // wins; under a cache-light measured mix the cheap-fresh one wins. On main
  // the per-endpoint mix never arrives, so mixSource stays "default".
  const CACHE_HEAVY = { input: 0.08, output: 0.05, cacheRead: 0.8, cacheWrite: 0.07 };
  const CACHE_LIGHT = { input: 0.45, output: 0.45, cacheRead: 0.05, cacheWrite: 0.05 };

  it("2. mix is measured: the winner flips with a cache-heavy vs cache-light ledger mix", () => {
    const cachey = endpoint("m", { providerID: "a", cost: { input: 2, output: 2, cacheRead: 0.1, cacheWrite: 0.1 } });
    const fresh = endpoint("m", { providerID: "b", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } });
    const heavy = route({
      catalog: [fresh, cachey],
      policy: { preset: "balanced" },
      services: { mix: { "a/m": CACHE_HEAVY, "b/m": CACHE_HEAVY }, mixDefault: CACHE_HEAVY },
    });
    expect(heavy.model?.providerID).toBe("a");
    expect(heavy.trace.winner!.cost.mixSource).toBe("measured");
    const light = route({
      catalog: [fresh, cachey],
      policy: { preset: "balanced" },
      services: { mix: { "a/m": CACHE_LIGHT, "b/m": CACHE_LIGHT }, mixDefault: CACHE_LIGHT },
    });
    expect(light.model?.providerID).toBe("b");
    expect(light.trace.winner!.cost.mixSource).toBe("measured");
  });

  it("2b. an endpoint with no ledger history is priced on the box's overall mixDefault", () => {
    // Both mixDefault entries are the same per-endpoint value in 2; here the
    // winner's cost is computed with mixDefault alone (no per-endpoint mix).
    const cachey = endpoint("m", { providerID: "a", cost: { input: 2, output: 2, cacheRead: 0.1, cacheWrite: 0.1 } });
    const fresh = endpoint("m", { providerID: "b", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } });
    const res = route({
      catalog: [fresh, cachey],
      policy: { preset: "balanced" },
      services: { mixDefault: CACHE_HEAVY },
    });
    expect(res.trace.winner!.cost.mixSource).toBe("measured");
    expect(res.model?.providerID).toBe("a");
  });

  // --- Test 3: implausible zero loses (catalogue reference wired) ----------
  const ORIG_SONNET = {
    id: "declared-sonnet",
    family: "sonnet",
    limit: { context: 262000 },
    benchmarks: [{ name: "SWE-Bench Verified", score: 0.85 }],
    cost: { input: 3, output: 15 },
  };

  it("3. a reseller quoting 0/0 for a model the catalogue prices in dollars loses", async () => {
    const services = await catalogueServices({
      declaredModels: { "b/declared-sonnet": { catalogId: "declared-sonnet", caches: false }, "a/declared-sonnet": { catalogId: "declared-sonnet", caches: false } },
      entries: { "declared-sonnet": ORIG_SONNET },
      endpoints: [{ providerID: "b", id: "declared-sonnet" }, { providerID: "a", id: "declared-sonnet" }],
    });
    const reseller = _normalizeProviderModel("b", "declared-sonnet", { id: "declared-sonnet", status: "active", cost: { input: 0, output: 0 }, capabilities: { toolcall: true } })!;
    const firstParty = _normalizeProviderModel("a", "declared-sonnet", { id: "declared-sonnet", status: "active", cost: { input: 3, output: 15 }, capabilities: { toolcall: true } })!;
    const res = chooseModel({
      intent: { kind: "start", agent: "general", needs: {}, contextTokens: 1000 },
      catalog: [reseller, firstParty],
      policy: { preset: "balanced" },
      services,
    });
    // The reseller's 0/0 is judged against the catalogue's real rate (it is NOT
    // a gift) — so the first party, quoting the real rate, wins within the
    // model's own cost contest.
    expect(res.model?.providerID).toBe("a");
  });

  it("3b. a declared-free endpoint still wins", async () => {
    const services = await catalogueServices({
      declaredModels: { "b/declared-sonnet": { catalogId: "declared-sonnet", price: "free", caches: false }, "a/declared-sonnet": { catalogId: "declared-sonnet", caches: false } },
      entries: { "declared-sonnet": ORIG_SONNET },
      endpoints: [{ providerID: "b", id: "declared-sonnet" }, { providerID: "a", id: "declared-sonnet" }],
    });
    const declaredFree = _normalizeProviderModel("b", "declared-sonnet", { id: "declared-sonnet", status: "active", cost: { input: 3, output: 15 }, capabilities: { toolcall: true } })!;
    const firstParty = _normalizeProviderModel("a", "declared-sonnet", { id: "declared-sonnet", status: "active", cost: { input: 3, output: 15 }, capabilities: { toolcall: true } })!;
    const res = chooseModel({
      intent: { kind: "start", agent: "general", needs: {}, contextTokens: 1000 },
      catalog: [declaredFree, firstParty],
      policy: { preset: "balanced" },
      services,
    });
    // A user-declared "free" is AUTHORITATIVE — the catalogue reference does not
    // re-classify it as implausible zero. The free endpoint wins.
    expect(res.model?.providerID).toBe("b");
  });

  // --- Test 5: subscription beats free (real codex subscription) -----------
  it("5. a well-paced subscription outranks a free model of equal task capability (5e)", async () => {
    // The real codex adapter: a *subscription* (kind) that also reports a credit
    // balance. On main the balance inference misclassifies it as credit.
    const snap: any = await codexSnapshot({
      rate_limit: { primary_window: { used_percent: 60, limit_window_seconds: 18000, reset_at: 2000 } },
      plan_type: "plus",
      credits: { balance: 14.2 },
    });
    // Position the session window ON PACE (consumed 0.6 / elapsed 0.6) so the
    // cost basis is the pace curve, not the gauge.
    const win = snap.windows[0];
    win.startedAt = 1000;
    win.resetsAt = 2000;
    const onPaceNow = 1000 + 0.6 * (2000 - 1000);
    const accounts = accountFor(codexAdapter, snap as any); // { openai: { kind: "subscription", balance: 14.2, windows: [...] } }
    const codexModel = endpoint("gpt", { providerID: "openai", tier: "balanced" });
    const freeModel = endpoint("free", { providerID: "f", tier: "fast", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    const res = route({
      catalog: [freeModel, codexModel],
      policy: { preset: "balanced" },
      nowMs: onPaceNow,
      services: {
        accounts: { openai: (accounts as any).openai },
        declared: { ...defaultDeclared([codexModel, freeModel]), "f/free": { catalogId: "free", price: "free" } },
      },
    });
    expect(res.model?.providerID).toBe("openai");
    expect(res.trace.winner!.cost.basis.startsWith("subscription")).toBe(true);
    expect(res.trace.winner!.cost.basis).toBe("subscription-pace");
  });

  // --- Test 6: exhausted is excluded, not expensive -------------------------
  it("6. an exhausted provider is unselectable even as the only candidate; the incumbent is kept", async () => {
    // The real claude adapter reporting a 100% session window → exhausted.
    const snap: any = await claudeSnapshot({
      five_hour: { utilization: 100, resets_at: 2000 },
      seven_day: { utilization: 30, resets_at: 2000 + 86400000 },
    });
    const accounts = accountFor(claudeAdapter, snap as any); // { anthropic: { kind: "subscription", windows: [pct 100], exhausted: true } }
    const only = endpoint("m", { providerID: "anthropic" });
    const incumbent = endpoint("inc", { providerID: "x" });
    const res = route({
      catalog: [only],
      policy: { preset: "balanced" },
      intent: { incumbent },
      services: { accounts: { anthropic: (accounts as any).anthropic } },
    });
    expect(res.model?.providerID).toBe("x");
    expect(res.changed).toBe(false);
    expect(res.reason.toLowerCase()).toContain("no general model passes constraints");
  });

  // --- Test 6b: OpenCode Go with a window at its cap is never chosen (AC8) --
  it("6b. an OpenCode Go meter reporting rate-limited makes every Go model unselectable; a Go meter with room keeps them selectable", async () => {
    const usage = (weekly: Record<string, unknown>) => ({
      usage: {
        rolling: { status: "ok", percent: 10, resetsAt: "2026-12-17T06:27:59.656Z" },
        weekly: { resetsAt: "2026-12-21T00:00:00.000Z", ...weekly },
        monthly: { status: "ok", percent: 5, resetsAt: "2027-01-10T22:34:18.000Z" },
      },
    });
    const goSnapshot = (body: unknown) =>
      opencodeGoAdapter.fetch({ readKey: async () => "k", fetchImpl: async () => fakeRes(200, body) });
    const go = endpoint("glm-5.3", { providerID: "opencode-go" });
    const incumbent = endpoint("inc", { providerID: "x" });

    const blocked: any = await goSnapshot(usage({ status: "rate-limited", percent: 40 }));
    const blockedRes = route({
      catalog: [go],
      policy: { preset: "balanced" },
      intent: { incumbent },
      services: { accounts: { "opencode-go": (accountFor(opencodeGoAdapter, blocked) as any)["opencode-go"] } },
    });
    expect(blockedRes.model?.providerID).toBe("x");
    expect(blockedRes.reason.toLowerCase()).toContain("no general model passes constraints");

    const roomy: any = await goSnapshot(usage({ status: "ok", percent: 40 }));
    const roomyRes = route({
      catalog: [go],
      policy: { preset: "balanced" },
      services: { accounts: { "opencode-go": (accountFor(opencodeGoAdapter, roomy) as any)["opencode-go"] } },
    });
    expect(roomyRes.model?.providerID).toBe("opencode-go");
  });

  // --- Test 7: stale never excludes -----------------------------------------
  // A stale 100% window (set by the usage poller the moment a reset passes) must
  // not escalate: it contributes neither exhaustion nor pace. On main the
  // exhaustion check ignores `stale` and drops the provider.
  // BET-1535 Block 3: the shared stale-window route (tests 7 / 7b).
  const staleAccountRoute = () => {
    const a = endpoint("m", { providerID: "a" });
    return route({
      catalog: [a],
      policy: { preset: "balanced" },
      services: { accounts: { a: { kind: "subscription", windows: [{ pct: 100, stale: true }] } } },
    });
  };

  it("7. a stale 100% window leaves the provider selectable", () => {
    const res = staleAccountRoute();
    expect(res.model?.providerID).toBe("a");
  });

  it("7b. if every window is stale the account is priced as if it had none (no-window), not exhausted", () => {
    const res = staleAccountRoute();
    expect(res.model?.providerID).toBe("a");
    expect(res.trace.winner!.cost.basis).toBe("subscription-no-window");
  });
});

describe("provider health in routing (BET-1270 6a)", () => {
  // Two endpoints of the SAME model with IDENTICAL cost/quality — the only
  // differing signal is provider health. Under economy the set is flattened and
  // ordered by cmpWithinModel, so a soft `failing` health must sort the failing
  // endpoint BEHIND the healthy one (placed after reliability, before cost).
  it("softly deprioritises a failing provider behind a healthy one", () => {
    const healthy = endpoint("claude-sonnet-4", { providerID: "healthy", tier: "deep", cost: { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 0.5 } });
    const failing = endpoint("claude-sonnet-4", { providerID: "failing", tier: "deep", cost: { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 0.5 } });
    const res = route({
      catalog: [failing, healthy],
      policy: { preset: "economy" },
      services: { health: { failing: "failing", healthy: "ok" } },
    });
    expect(res.model?.providerID).toBe("healthy");
    expect((res.alternatives ?? []).map((a: any) => a.providerID)).toContain("failing");
    expect(res.trace.considered).toBe(2);
  });

  it("NEVER drops a failing provider — only failing candidates still route", () => {
    const a = endpoint("claude-haiku", { providerID: "x", tier: "deep", cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.5 } });
    const b = endpoint("claude-haiku", { providerID: "y", tier: "deep", cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.5 } });
    const res = route({
      catalog: [a, b],
      policy: { preset: "economy" },
      services: { health: { x: "failing", y: "failing" } },
    });
    expect(res.model).toBeTruthy();
    expect(res.trace.dropped.length).toBe(0);
  });

  it("out-of-credit and rate-limited still EXCLUDE (hard), not deprioritise", () => {
    for (const state of ["out-of-credit", "rate-limited"]) {
      const res = route({
        catalog: [endpoint("m", { providerID: "p" })],
        policy: { preset: "balanced" },
        services: { health: { p: state } },
      });
      // BET-1535 (S3): with no incumbent to fall back to, health being the
      // only killer yields the typed verdict, not a silent null model.
      expect(res.kind).toBe("no-healthy-endpoint");
      expect((res as any).excluded).toEqual(["p/m"]);
      expect(res.reason).toContain("no healthy general endpoint available");
    }
  });
});

describe("incumbentStillEligible (BET-1270 6e)", () => {
  it("returns true for a describable incumbent (declared catalogue identity)", () => {
    const incumbent = endpoint("claude-sonnet-4", { providerID: "anthropic", tier: "deep" });
    const services = {
      declared: { "anthropic/claude-sonnet-4": { catalogId: "claude-sonnet-4" } },
    };
    expect(incumbentStillEligible(incumbent, services)).toBe(true);
  });

  it("returns false for an incumbent Auto can no longer describe", () => {
    const incumbent = endpoint("opaque", { providerID: "custom" });
    expect(
      incumbentStillEligible(incumbent, {
        declared: {},
        catalogMatcher: { lookupModel: () => null, matchModel: () => ({ kind: "none", candidates: [] }) },
        catalogEntryFor: () => null,
      }),
    ).toBe(false);
  });

  it("returns true for a null / absent incumbent", () => {
    expect(incumbentStillEligible(null, undefined)).toBe(true);
  });
});

describe("describeDecision", () => {
  it("formats a full decision with every field, asserted whole", () => {
    const decision = {
      model: { providerID: "anthropic", modelID: "claude-opus-5" },
      reason: "build → deep tier: anthropic/claude-opus-5",
      trace: {
        considered: 10,
        dropped: [
          { stage: "capable", reason: "subscription-pace", n: 3 },
          { stage: "eligible", reason: "no-tools", n: 2 },
        ],
        intent: { contextTokens: 142000, needs: { image: true, tools: true } },
        winner: { cost: { basis: "subscription-pace", mixSource: "measured" } },
      },
    };
    expect(describeDecision(decision, { surface: "main", agent: "build" })).toBe(
      "[router] main/build → anthropic/claude-opus-5 · ctx=142000 needs=image,tools · considered=10 dropped=5 · subscription-pace mix=measured · build → deep tier: anthropic/claude-opus-5",
    );
  });

  it("prints ctx=absent for an undefined context size, never ctx=0", () => {
    const decision = {
      model: { providerID: "anthropic", id: "claude-opus-5" },
      reason: "build → deep tier",
      trace: {
        considered: 1,
        dropped: [],
        intent: { needs: {} },
        winner: { cost: {} },
      },
    };
    const line = describeDecision(decision, { surface: "main", agent: "build" });
    expect(line).toContain("ctx=absent");
    expect(line).not.toContain("ctx=0");
  });

  it("keeps a caller's 0 visible as ctx=0", () => {
    const decision = {
      model: { providerID: "anthropic", id: "claude-opus-5" },
      reason: "build → deep tier",
      trace: {
        considered: 1,
        dropped: [],
        intent: { contextTokens: 0, needs: {} },
        winner: { cost: {} },
      },
    };
    expect(describeDecision(decision, { surface: "main", agent: "build" })).toContain("ctx=0");
  });

  it("lists true needs sorted alphabetically, comma-joined without spaces", () => {
    const decision = {
      model: { providerID: "anthropic", id: "claude-opus-5" },
      reason: "x",
      trace: {
        considered: 1,
        dropped: [],
        intent: { needs: { tools: true, image: true } },
        winner: { cost: {} },
      },
    };
    expect(describeDecision(decision, { surface: "main", agent: "build" })).toContain("needs=image,tools");
  });

  it("prints needs=none for empty and absent needs", () => {
    const empty = {
      model: { providerID: "anthropic", id: "claude-opus-5" },
      reason: "x",
      trace: { considered: 1, dropped: [], intent: { needs: {} }, winner: { cost: {} } },
    };
    const absent = {
      model: { providerID: "anthropic", id: "claude-opus-5" },
      reason: "x",
      trace: { considered: 1, dropped: [], intent: {}, winner: { cost: {} } },
    };
    expect(describeDecision(empty, { surface: "main", agent: "build" })).toContain("needs=none");
    expect(describeDecision(absent, { surface: "main", agent: "build" })).toContain("needs=none");
  });

  it("excludes false-valued needs", () => {
    const decision = {
      model: { providerID: "anthropic", id: "claude-opus-5" },
      reason: "x",
      trace: {
        considered: 1,
        dropped: [],
        intent: { needs: { image: false, tools: true } },
        winner: { cost: {} },
      },
    };
    expect(describeDecision(decision, { surface: "main", agent: "build" })).toContain("needs=tools");
    expect(describeDecision(decision, { surface: "main", agent: "build" })).not.toContain("image");
  });

  it("prints a dash winner and does not throw when there is no winner", () => {
    const decision = {
      model: null,
      reason: "no build model passes constraints",
      trace: { considered: 0, dropped: [], intent: { needs: {} }, winner: null },
    };
    const line = describeDecision(decision, { surface: "main", agent: "build" });
    expect(line).toContain("→ -");
    // no throw
    expect(line).toContain("· none mix=default · no build model passes constraints");
  });

  it("formats a null decision as a well-formed line, no throw", () => {
    const line = describeDecision(null, { surface: "main", agent: "general" });
    expect(line).toBe(
      "[router] main/general → - · ctx=absent needs=none · considered=0 dropped=0 · none mix=default · -",
    );
  });

  it("uses the sub surface for the subagent call site", () => {
    const decision = {
      model: { providerID: "anthropic", id: "claude-sonnet-4" },
      reason: "explore → fast tier",
      trace: { considered: 1, dropped: [], intent: { needs: { tools: true } }, winner: { cost: {} } },
    };
    expect(describeDecision(decision, { surface: "sub", agent: "explore" })).toMatch(/^\[router\] sub\/explore /);
  });
});

// --- Optimizer P2.3: pressure + eco (BET-1345) ------------------------------
// The R constant matches marginalCost's RESET_RAMP_MS so an on-pace window
// prices at exactly the exchange/overage rate.
const R = RESET_RAMP_MS;

// An on-pace subscription account at a published overage price: cost = rate.
function subAccount(overagePrice: number): Record<string, unknown> {
  return {
    kind: "subscription",
    windows: [{ kind: "session", pct: 60, startedAt: -1.5 * R, resetsAt: R }],
    overagePrice,
  };
}

describe("modelRouter — pacing pressure (shadow price)", () => {
  // Both endpoints are the same model on two subscription providers; the
  // within-model contest is decided purely by marginal cost, so a shadow price
  // on A deterministically flips the winner to B.
  const a = () => endpoint("m", { providerID: "a", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } });
  const b = () => endpoint("m", { providerID: "b", cost: { input: 10, output: 10, cacheRead: 10, cacheWrite: 10 } });
  const POLICY = { preset: "balanced" };
  const services = (extra: Record<string, unknown> = {}) => ({ accounts: { a: subAccount(1), b: subAccount(105) }, ...extra });

  it("pressure absent → routing is byte-identical to today (regression pin)", () => {
    const catalog = [a(), b()];
    const base = route({ catalog, intent: { contextTokens: 20_000 }, policy: POLICY, services: services() });
    // eco defaults to 0 → the configured preset is used verbatim, no flattening.
    expect(base.trace.target.eco).toBe(0);
    expect(base.trace.winner!.cost.basis).not.toContain("pressure");
    expect(base.model?.providerID).toBe("a");
    // A shadowPrice marginalCost skips (lambda 0 / null tokensPerPct) is identical.
    const inert = route({
      catalog,
      intent: { contextTokens: 20_000 },
      policy: POLICY,
      services: services({ pressure: { a: { lambda: 0, tokensPerPct: null, deficit: 0, ecoLevel: 0, protection: false } } }),
    });
    expect(inert.model?.providerID).toBe("a");
    expect(inert.trace.winner!.cost.basis).toBe(base.trace.winner!.cost.basis);
  });

  it("pressure on provider A flips an endpoint on provider B to win where A won before", () => {
    const catalog = [a(), b()];
    const base = route({ catalog, intent: { contextTokens: 20_000 }, policy: POLICY, services: services() });
    expect(base.model?.providerID).toBe("a");
    const pressured = route({
      catalog,
      intent: { contextTokens: 20_000 },
      policy: POLICY,
      services: services({ pressure: { a: { lambda: 1, tokensPerPct: 100, deficit: 25, ecoLevel: 1, protection: false } } }),
    });
    // pressure on a = 1*(20000/100)*1 = 200 → a's cost 201 > b's 105.
    expect(pressured.model?.providerID).toBe("b");
  });
});

describe("modelRouter — eco level moves the target, never the floor", () => {
  it("ecoLevel >= 2 flattens the model partition even while preset is 'balanced'", () => {
    const strong = endpoint("strong", { tier: "balanced", score: 0.6, providerID: "a", cost: { input: 100, output: 100, cacheRead: 50, cacheWrite: 50 } });
    const weak = endpoint("weak", { tier: "balanced", score: 0.45, providerID: "b", cost: { input: 1, output: 1, cacheRead: 0.5, cacheWrite: 0.5 } });
    // Without eco, "balanced" keeps the partition: strong wins.
    const baseline = route({ catalog: [strong, weak], policy: { preset: "balanced" } });
    expect(baseline.model?.id).toBe("strong");
    // At eco level 3 the effective preset becomes economy → cheap weak wins.
    const res = route({ catalog: [strong, weak], policy: { preset: "balanced" }, services: { ecoLevel: 3 } });
    expect(res.model?.id).toBe("weak");
    expect(res.reason.toLowerCase()).toContain("economy");
  });

  it("meetsFloor still rejects a below-floor model for build at eco level 3", () => {
    // build's floor is >= balanced (0.4); a fast (0.25) model never passes it.
    const fast = endpoint("below-floor", { tier: "fast", providerID: "a" });
    const res = route({ catalog: [fast], intent: { agent: "build" }, services: { ecoLevel: 3 } });
    // Eco relaxed the TARGET tier (economy/build → balanced) but the floor held:
    // the only candidate is below the floor, so no model is offered.
    expect(res.model).toBeNull();
  });
});

// --- BET-1535 (S3): fail closed — the ordered rule at the fallback points ----
// The router must never hand back an endpoint it knows is dead. I1 is strictly
// prior: an excluded incumbent is never returned, including on fallback paths.
// I2: the verdict names the true cause. The consequence pinned by the issue: a
// healthy incumbent that is merely UNQUALIFIED (context too small, wrong
// modality) still takes today's path — only health can produce the verdict.
describe("chooseModel — no-healthy-endpoint verdict (BET-1535)", () => {
  it("rule 2: all candidates excluded → typed verdict; the excluded incumbent is NOT returned", () => {
    // The incumbent is itself on the excluded provider: today's code would
    // hand it back, which is exactly the fail-open S3 closes.
    const incumbent = endpoint("m", { providerID: "p" });
    const res = route({
      catalog: [endpoint("m", { providerID: "p" }), endpoint("m2", { providerID: "q" })],
      policy: { preset: "balanced" },
      intent: { incumbent },
      services: { health: { p: "out-of-credit", q: "rate-limited" } },
    });
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).model).toBeUndefined();
    expect(res.trace.winner).toBeNull();
    // Every candidate the router knows is dead is named, incumbent included.
    expect((res as any).excluded).toEqual(expect.arrayContaining(["p/m", "q/m2"]));
    expect((res as any).excluded).toContain("p/m");
  });

  it("rule 2: an excluded fallback incumbent with an EMPTY health-neutral set still yields the verdict (I1 forced)", () => {
    // The only candidate is dropped for a NON-health reason (too small for the
    // context), so no candidate would survive without health — the health-
    // neutral set is empty — and the incumbent itself is health-excluded.
    const incumbent = endpoint("tiny", { providerID: "p", tier: "deep" });
    const res = route({
      catalog: [endpoint("small", { providerID: "p", tier: "fast", limit: { context: 128_000 } })],
      policy: { preset: "balanced" },
      intent: { incumbent, contextTokens: 200_000 },
      services: { health: { p: "out-of-credit" } },
    });
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).model).toBeUndefined();
    expect((res as any).excluded).toEqual(["p/tiny"]);
  });

  it("rule 3: a non-empty health-neutral set yields the verdict (health is why there is nothing)", () => {
    const res = route(soleExcludedRoute());
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).excluded).toEqual(["p/dead"]);
  });

  it("rule 4: a healthy-but-unqualified incumbent still takes today's path (regression guard)", () => {
    // The sole candidate is the incumbent, dropped for context headroom — a
    // non-health reason. Health excludes nothing; today's behaviour stands.
    const incumbent = endpoint("small", { providerID: "p", tier: "fast", limit: { context: 128_000 } });
    const res = route({
      catalog: [incumbent],
      policy: { preset: "balanced" },
      intent: { incumbent, contextTokens: 200_000 },
    });
    expect(res.kind).toBe("unrouted");
    expect(res.model).toBe(incumbent);
    expect(res.changed).toBe(false);
    expect(res.reason).toContain("no general model passes constraints");
  });

  it("band-empty: rule 2 fires on an excluded incumbent even though survivors existed", () => {
    // All survivors sit below build's quality floor, so the band is empty and
    // today's code returns the incumbent — but the incumbent's provider is
    // rate-limited, so I1 (strictly prior) forces the typed verdict.
    const res = route(belowFloorBuildRoute({ p: "rate-limited" }));
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).excluded).toEqual(["p/low"]);
  });

  it("band-empty: a healthy incumbent still takes today's path (the floor, not health, emptied the band)", () => {
    const res = route(belowFloorBuildRoute());
    expect(res.kind).toBe("unrouted");
    expect(res.model?.providerID).toBe("p");
    expect(res.reason).toContain("above the 0.4 floor");
  });

  it("off-path: routing inactive and mid-exchange are unrouted, never verdicts", () => {
    const incumbent = endpoint("m", { providerID: "p" });
    const off = route({ catalog: [], policy: {}, intent: { incumbent } });
    expect(off.kind).toBe("unrouted");
    expect(off.model).toBe(incumbent);
    const mid = route({ catalog: [], policy: { preset: "balanced" }, intent: { kind: "mid-exchange", incumbent } });
    expect(mid.kind).toBe("unrouted");
    expect(mid.model).toBe(incumbent);
  });

  it("selected carries the kind on the normal path", () => {
    const res = route({ catalog: [endpoint("m")], policy: { preset: "balanced" } });
    expect(res.kind).toBe("selected");
    expect(res.model).toBeTruthy();
  });
});

describe("chooseModel — the endpoint register (W4/BET-1536)", () => {
  it("an endpoint-register `dead` state excludes the endpoint; an unproven one does not", () => {
    const dead = endpoint("m", { providerID: "a" });
    const incumbent = endpoint("inc", { providerID: "x" });
    const res = route({
      catalog: [dead],
      policy: { preset: "balanced" },
      services: { endpointHealth: { [keyOf(dead)]: "dead" } },
      intent: { incumbent },
    });
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).excluded).toEqual([keyOf(dead)]);
    // healthOnly: every drop was a health drop (the W8 self-doubt input).
    expect((res as any).healthOnly).toBe(true);

    const soft = endpoint("m2", { providerID: "b" });
    const res2 = route({
      catalog: [soft],
      policy: { preset: "balanced" },
      services: { endpointHealth: { [keyOf(soft)]: "unproven" } },
      intent: { incumbent: endpoint("inc", { providerID: "x" }) },
    });
    expect(res2.kind).toBe("selected");
    expect((res2 as any).model?.providerID).toBe("b");
  });

  it("not-found and forbidden are authoritative endpoint exclusions; an expired rate-limit deadline is not", () => {
    for (const state of ["not-found", "forbidden"]) {
      const only = endpoint("m", { providerID: "a" });
      const res = route({
        catalog: [only],
        policy: { preset: "balanced" },
        services: { endpointHealth: { [keyOf(only)]: state } },
        intent: { incumbent: endpoint("inc", { providerID: "x" }) },
      });
      expect(res.kind).toBe("no-healthy-endpoint");
      expect((res as any).excluded).toEqual([keyOf(only)]);
    }
    const ok = endpoint("m", { providerID: "a" });
    const res = route({
      catalog: [ok],
      policy: { preset: "balanced" },
      // The deadline in the map is RESOLVED by the register before the router
      // sees it: an expired deadline simply is not there. The map value is
      // the state string; an absent key is permissive.
      services: { endpointHealth: {} },
      intent: { incumbent: endpoint("inc", { providerID: "x" }) },
    });
    expect(res.kind).toBe("selected");
  });

  it("the account register takes precedence: an account exclusion wins over the endpoint state (§4.4)", () => {
    const only = endpoint("m", { providerID: "a" });
    const res = route({
      catalog: [only],
      policy: { preset: "balanced" },
      services: { health: { a: "out-of-credit" }, endpointHealth: { [keyOf(only)]: "dead" } },
      intent: { incumbent: endpoint("inc", { providerID: "x" }) },
    });
    expect(res.kind).toBe("no-healthy-endpoint");
    expect(res.reason).toContain("out-of-credit");
  });

  it("the incumbent's ENDPOINT state excludes it from incumbency (the health-neutral path)", () => {
    const incumbent = endpoint("m", { providerID: "p" });
    const res = route({
      catalog: [incumbent],
      policy: { preset: "balanced" },
      services: { endpointHealth: { [keyOf(incumbent)]: "dead" } },
      intent: { incumbent },
    });
    // The incumbent was the sole candidate and its ENDPOINT register state
    // (not its provider) is what killed it — the verdict fires with the key.
    expect(res.kind).toBe("no-healthy-endpoint");
    expect((res as any).excluded).toContain(keyOf(incumbent));
  });

  it("degraded deprioritises without excluding, and an unroutable surface ignores health entirely", () => {
    const degraded = endpoint("m", { providerID: "a" });
    const clean = endpoint("m", { providerID: "b" });
    const res = route({
      catalog: [degraded, clean],
      policy: { preset: "balanced" },
      services: { endpointHealth: { [keyOf(degraded)]: "degraded" } },
      intent: { incumbent: null },
    });
    expect(res.kind).toBe("selected");
    expect((res as any).model?.providerID).toBe("b"); // the clean endpoint outranks the degraded one
  });
});

// --- Quota scarcity (soft rank) ---------------------------------------------
// The live incident: OpenAI at 99% of a weekly window resetting in ~3 days,
// Anthropic at 18% resetting in ~7 hours, a declared-FREE endpoint on the box.
// Every subscription priced at $0 and the higher-quality OpenAI model kept
// winning. Scarcity is now a soft rank that sorts before quality/cost.
describe("modelRouter — quota scarcity", () => {
  const HOUR = 60 * 60 * 1000;
  const NOW = 1_000 * HOUR;
  const depleted = { kind: "subscription", windows: [{ kind: "session", label: "7d", pct: 99, resetsAt: NOW + 78 * HOUR }] };
  const roomy = {
    kind: "subscription",
    windows: [
      { kind: "session", label: "5h", pct: 13, resetsAt: NOW + 4 * HOUR },
      { kind: "weekly", label: "7d", pct: 18, resetsAt: NOW + 7 * HOUR },
    ],
  };

  it("quotaScarcity: nearly depleted with a distant reset = 2; near reset = 0; over pace = 1", () => {
    expect(quotaScarcity(depleted, null, NOW)).toBe(2);
    expect(quotaScarcity(roomy, null, NOW)).toBe(0);
    // 95% but resetting within the horizon: about to refill → not scarce.
    expect(
      quotaScarcity({ kind: "subscription", windows: [{ pct: 95, resetsAt: NOW + SCARCE_RESET_HORIZON_MS - HOUR }] }, null, NOW),
    ).toBe(0);
    // A stale window never counts.
    expect(quotaScarcity({ kind: "subscription", windows: [{ pct: 99, resetsAt: NOW + 78 * HOUR, stale: true }] }, null, NOW)).toBe(0);
    // Pacing controller: well over pace, or projected to run out → 1.
    expect(quotaScarcity(roomy, { ecoLevel: 2 }, NOW)).toBe(1);
    expect(quotaScarcity(roomy, { ecoLevel: 1, protection: true }, NOW)).toBe(1);
    expect(quotaScarcity(roomy, { ecoLevel: 1, protection: false }, NOW)).toBe(0);
    // Non-subscription accounts carry no window scarcity.
    expect(quotaScarcity({ kind: "credit", balance: 5 }, null, NOW)).toBe(0);
    expect(quotaScarcity(undefined, undefined, NOW)).toBe(0);
  });

  const catalog = () => [
    endpoint("gpt-deep", { providerID: "openai", tier: "deep", score: 0.95 }),
    endpoint("claude-deep", { providerID: "anthropic", tier: "deep", score: 0.86 }),
    endpoint("free-fast", { providerID: "voska", tier: "fast", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
  ];
  const services = (extra: Record<string, unknown> = {}) => {
    const c = catalog();
    return {
      accounts: { openai: depleted, anthropic: roomy },
      declared: { ...defaultDeclared(c), "voska/free-fast": { catalogId: "free-fast", price: "free" } },
      ...extra,
    };
  };

  it("balanced: the roomy plan's deep model beats a higher-quality deep model on a depleted plan", () => {
    const res = route({ catalog: catalog(), policy: { preset: "balanced" }, intent: { agent: "build" }, nowMs: NOW, services: services() });
    expect(res.model?.providerID).toBe("anthropic");
  });

  it("counterfactual: with the same usage on both plans, quality decides again (OpenAI wins)", () => {
    const res = route({
      catalog: catalog(),
      policy: { preset: "balanced" },
      intent: { agent: "build" },
      nowMs: NOW,
      services: services({ accounts: { openai: roomy, anthropic: roomy } }),
    });
    expect(res.model?.providerID).toBe("openai");
  });

  it("economy (eco pressure from the depleted plan) still routes deep work to the roomy plan", () => {
    const res = route({
      catalog: catalog(),
      policy: { preset: "balanced" },
      intent: { agent: "plan" },
      nowMs: NOW,
      services: services({ ecoLevel: 3, pressure: { openai: { lambda: 0, tokensPerPct: null, deficit: 68, ecoLevel: 3, protection: true } } }),
    });
    expect(res.trace.target.eco).toBe(3);
    expect(res.model?.providerID).toBe("anthropic");
  });

  it("soft, not a drop: a depleted plan still runs when it is the only qualifying endpoint", () => {
    const only = [endpoint("gpt-deep", { providerID: "openai", tier: "deep", score: 0.95 })];
    const res = route({ catalog: only, policy: { preset: "balanced" }, intent: { agent: "build" }, nowMs: NOW, services: { accounts: { openai: depleted } } });
    expect(res.model?.providerID).toBe("openai");
  });

  it("a free endpoint no longer zeroes subscription prices: the paid alternative anchors the rate", () => {
    const paid = endpoint("paid", { providerID: "credit", tier: "balanced", cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });
    const sub = endpoint("sub", { providerID: "anthropic", tier: "balanced" });
    const free = endpoint("free", { providerID: "voska", tier: "fast", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
    const c = [paid, sub, free];
    const res = route({
      catalog: c,
      policy: { preset: "balanced" },
      intent: { agent: "general" },
      nowMs: NOW,
      services: {
        accounts: { anthropic: roomy },
        declared: { ...defaultDeclared(c), "voska/free": { catalogId: "free", price: "free" } },
      },
    });
    expect(res.model?.providerID).toBe("anthropic");
    // Before: the free endpoint made the exchange rate 0 → cost exactly 0.
    expect(res.trace.winner!.cost.value).toBeGreaterThan(0);
  });
});

// Model-scoped caps in routing (seat-placement spec §4): the endpoint's own
// model id decides which windows limit it. Accounts come from the REAL Claude
// adapter + accountsFromSnapshots; candidates are real normalised endpoints
// ({providerID, id}) and the RPC shape ({providerID, modelID}).
describe("routing applicability of model-scoped windows", () => {
  const SESSION_RESET = Date.parse("2026-10-08T16:59:59+00:00");
  const FABLE_RESET = Date.parse("2026-10-14T05:00:00+00:00");
  const WEEKLY_RESET = Date.parse("2026-10-13T05:00:00+00:00");

  async function teamAccount(fablePct: number) {
    const snap: any = await claudeSnapshot({
      five_hour: { utilization: 15, resets_at: "2026-10-08T16:59:59+00:00" },
      seven_day: null,
      limits: [
        { kind: "session", group: "session", percent: 15, resets_at: "2026-10-08T16:59:59+00:00", scope: null, is_active: true },
        { kind: "weekly", group: "weekly", percent: 40, resets_at: "2026-10-13T05:00:00+00:00", scope: null, is_active: true },
        { kind: "weekly_scoped", group: "weekly", percent: fablePct, resets_at: "2026-10-14T05:00:00+00:00", scope: { model: { display_name: "Fable" } }, is_active: true },
      ],
    });
    return (accountFor(claudeAdapter, snap) as any).anthropic;
  }

  const NOW_MS = SESSION_RESET - 3_600_000;
  const opus = { providerID: "anthropic", id: "claude-opus-5-5", cost: { input: 15, output: 15 } };
  const fable = { providerID: "anthropic", id: "claude-fable-5-1", cost: { input: 15, output: 15 } };
  const fableRpc = { providerID: "anthropic", modelID: "claude-fable-5-1", cost: { input: 15, output: 15 } };
  const unknownModel = { providerID: "anthropic", cost: { input: 15, output: 15 } };

  it("a full Fable cap does not exhaust an Opus endpoint, and does exhaust a Fable one (id and modelID shapes)", async () => {
    const account = await teamAccount(100);
    expect(account.windows.map((w: any) => w.kind)).toEqual(["session", "weekly", "weekly_scoped:fable"]);
    expect(marginalCost({ model: opus, account, nowMs: NOW_MS }).exhausted).toBe(false);
    expect(marginalCost({ model: fable, account, nowMs: NOW_MS }).exhausted).toBe(true);
    expect(marginalCost({ model: fableRpc, account, nowMs: NOW_MS }).exhausted).toBe(true);
  });

  it("an unknown model (candidate without an id) ignores scoped windows", async () => {
    const account = await teamAccount(100);
    expect(marginalCost({ model: unknownModel, account, nowMs: NOW_MS }).exhausted).toBe(false);
    expect(applicableLiveWindows(account, unknownModel).map((w: any) => w.kind)).toEqual(["session", "weekly"]);
    expect(applicableLiveWindows(account, null).map((w: any) => w.kind)).toEqual(["session", "weekly"]);
  });

  it("the pacing price of an Opus endpoint ignores the Fable cap; a Fable endpoint is priced by it when it is the scarcest", async () => {
    const account = await teamAccount(95);
    const withCap = marginalCost({ model: opus, account, nowMs: NOW_MS, replacementCost: 10 });
    const withoutCap = marginalCost({ model: opus, account: { ...account, windows: account.windows.filter((w: any) => !w.scope) }, nowMs: NOW_MS, replacementCost: 10 });
    expect(withCap.cost).toBe(withoutCap.cost);
    const fableCost = marginalCost({ model: fable, account, nowMs: NOW_MS, replacementCost: 10 });
    expect(fableCost.cost).toBeGreaterThanOrEqual(withCap.cost);
    expect(fableCost.exhausted).toBe(false);
  });

  it("modelUsability: Opus stays usable behind a full Fable cap; Fable is unusable, back at the cap's reset", async () => {
    const account = await teamAccount(100);
    const services = { accounts: { anthropic: account } };
    expect(modelUsability(opus, services, NOW_MS)).toEqual({ model: "anthropic/claude-opus-5-5", usable: true, reason: null, resetsAt: null });
    expect(modelUsability(fable, services, NOW_MS)).toEqual({
      model: "anthropic/claude-fable-5-1", usable: false, reason: "plan usage limit reached", resetsAt: FABLE_RESET,
    });
    expect(modelUsability(fableRpc, services, NOW_MS).resetsAt).toBe(FABLE_RESET);
    expect(modelUsability(unknownModel, services, NOW_MS).usable).toBe(true);
  });

  it("exhaustion and recovery use one filter: the weekly at 100% exhausts everyone and the latest applicable reset wins", async () => {
    const account = await teamAccount(100);
    const full = { ...account, windows: account.windows.map((w: any) => (w.kind === "weekly" ? { ...w, pct: 100 } : w)) };
    const services = { accounts: { anthropic: full } };
    expect(modelUsability(opus, services, NOW_MS)).toMatchObject({ usable: false, resetsAt: WEEKLY_RESET });
    // Fable sees both full windows: usable again only once the LATER one resets.
    expect(modelUsability(fable, services, NOW_MS)).toMatchObject({ usable: false, resetsAt: FABLE_RESET });
    for (const m of [opus, fable, unknownModel]) {
      const exhausted = marginalCost({ model: m, account: full, nowMs: NOW_MS }).exhausted;
      expect(modelUsability(m, services, NOW_MS).usable).toBe(!exhausted);
    }
  });

  it("#109: a Kimi plan whose meter reads 100% is unusable until the window's reset (what a refusal's meter refresh shows)", () => {
    const WEEK_RESET = NOW_MS + 3 * 24 * 3_600_000;
    const kimiModel = { providerID: "kimi-for-coding", id: "kimi-k2" };
    const accounts = accountsFromSnapshots([
      { provider: "kimi", providerIDs: ["kimi-for-coding"], kind: "subscription", windows: [{ kind: "weekly", pct: 100, resetsAt: WEEK_RESET }] },
    ]);
    expect(modelUsability(kimiModel, { accounts }, NOW_MS)).toEqual({
      model: endpointKey(kimiModel), usable: false, reason: "plan usage limit reached", resetsAt: WEEK_RESET,
    });
    const roomy = accountsFromSnapshots([
      { provider: "kimi", providerIDs: ["kimi-for-coding"], kind: "subscription", windows: [{ kind: "weekly", pct: 40, resetsAt: WEEK_RESET }] },
    ]);
    expect(modelUsability(kimiModel, { accounts: roomy }, NOW_MS).usable).toBe(true);
  });

  it("an inactive or stale window never limits an endpoint", async () => {
    const account = await teamAccount(100);
    const inactive = { ...account, windows: account.windows.map((w: any) => (w.scope ? { ...w, active: false } : w)) };
    const stale = { ...account, windows: account.windows.map((w: any) => (w.scope ? { ...w, stale: true } : w)) };
    for (const a of [inactive, stale]) {
      expect(marginalCost({ model: fable, account: a, nowMs: NOW_MS }).exhausted).toBe(false);
      expect(applicableLiveWindows(a, fable).map((w: any) => w.kind)).toEqual(["session", "weekly"]);
    }
  });

  it("a {providerID, modelID} Fable candidate is priced by the cap at 95 through route(): above an Opus one, and above the same account without the cap", async () => {
    const account = await teamAccount(95);
    const noCap = { ...account, windows: account.windows.filter((w: any) => !w.scope) };
    // The RPC shape: modelID, no id (the merged identity must keep the id the filter reads).
    const asRpc = (id: string) => {
      const { id: _drop, ...rest } = endpoint(id, { providerID: "anthropic", cost: { input: 15, output: 15, cacheRead: 1, cacheWrite: 1 } }) as any;
      return { ...rest, modelID: id };
    };
    // A paid pay-per-token endpoint in the catalogue gives the subscription its exchange rate; the
    // candidate under test is the incumbent, so `costs.incumbent` is ITS marginal cost whoever wins.
    const paid = endpoint("paid-model", { providerID: "pay", cost: { input: 10, output: 10, cacheRead: 1, cacheWrite: 1 } });
    const priced = (id: string, acct: any) => {
      const c = asRpc(id);
      const res: any = route({
        catalog: [c, paid],
        policy: { preset: "balanced" },
        intent: { incumbent: c },
        nowMs: NOW_MS,
        services: { accounts: { anthropic: acct, pay: { kind: "credit", balance: 100 } }, declared: { [keyOf(c)]: { catalogId: id }, [keyOf(paid)]: { catalogId: "paid-model" } } },
      });
      expect(res.kind).toBe("selected");
      return res.costs.incumbent as number;
    };
    const fableCost = priced("claude-fable-5-1", account);
    const opusCost = priced("claude-opus-5-5", account);
    expect(fableCost).toBeGreaterThan(opusCost);
    expect(fableCost).toBeGreaterThan(priced("claude-fable-5-1", noCap));
  });

  it("an Opus endpoint stays routable behind a full Fable cap", async () => {
    const account = await teamAccount(100);
    const only = endpoint("claude-opus-5-5", { providerID: "anthropic" });
    const res = route({ catalog: [only], policy: { preset: "balanced" }, services: { accounts: { anthropic: account } } });
    expect(res.model?.providerID).toBe("anthropic");
    const fableOnly = endpoint("claude-fable-5-1", { providerID: "anthropic" });
    const blocked = route({ catalog: [fableOnly], policy: { preset: "balanced" }, services: { accounts: { anthropic: account } } });
    expect(blocked.model).toBeNull();
  });
});
