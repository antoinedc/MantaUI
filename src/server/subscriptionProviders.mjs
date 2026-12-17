// Subscription-provider registry + pure resolvers (BET-308, BET-309).
//
// The renderer UI is dumb on purpose: a single `IPC.opencodeProviderAuth`
// channel dispatches one of five actions (status / start / code / key /
// disconnect) and every rendering decision lives here. This file holds the
// registry of supported providers and the PURE functions that resolve an
// opencode auth-method array into a usable action. All HTTP I/O lives in
// src/server/opencode.mjs; this module never touches the network.
//
// Analogues: src/server/launcherRegistry.mjs (the AI-CLI TUI registry) and
// src/server/launchers.mjs (the availability probe over it). Mirror those
// files' shape — registry + a small findXxx — and add the auth-method
// resolver as the third leg. No provider-specific knowledge here other
// than the registry table itself.
//
// id        stable provider id, also opencode's auth-store key. NEVER reuse
//           or rename without a migration. Persisted in the user's
//           localStorage by the renderer.
// label     human label for the connect card.
// plan      the plan the user is paying for (Claude Pro/Max, ChatGPT
//           Plus/Pro, Kimi For Coding). Rendered on the connect card.
// prefer    ordered preference list for selecting an auth method. Each
//           entry's `type` and lowercased `match` are matched against an
//           opencode method's `type` and lowercased `label`. The first
//           match wins. An empty array means "do not use the prefer path"
//           (Kimi: opencode reports no auth methods, only the generic
//           API-key write works).
// detect    filesystem probe hints — files whose existence strongly
//           implies the provider is connected (e.g. Claude's credential
//           file). Reserved for a later stage's install-time detection
//           (BET-308 stage 2); ignored here.
// console   the web URL where the user creates an API key for this
//           provider, if any. Null where no separate console exists
//           (Claude: signed in via `claude` CLI; ChatGPT: signed in via
//           the OAuth flow itself).
// docs      the canonical "how to use this provider with opencode" doc.
// regions   (optional) the opencode provider ids one row stands for, when the
//           row is not itself an opencode provider (Kimi). The row is connected
//           when any of them is; its health and usage are read under them.

import { KIMI_ROW_ID, KIMI_REGION_IDS } from "./kimiRegion.mjs";

export const SUBSCRIPTION_PROVIDERS = [
  {
    id: "anthropic",
    label: "Claude",
    plan: "Claude Pro / Max",
    prefer: [{ type: "oauth", match: "claude code account" }],
    detect: ["~/.claude/.credentials.json"],
    // BET-1320: the opencode-claude-auth plugin re-syncs
    // ~/.claude/.credentials.json into opencode's auth store at startup and
    // every 5 minutes, so deleting the anthropic credential is undone within
    // minutes — Manta cannot deliver a Disconnect for this row. When this
    // detect path is present, the status branch flags the row as externally
    // managed and the renderer shows the owner instead of a dead button.
    managedBy: "the Claude CLI on this box",
    console: null,
    docs: "https://claude.com/pricing",
    // BET-354: tag that flags this row for the claude-login connect shape
    // + the `claude auth login` spawn path. Kept here (rather than
    // special-cased in describeConnectShape by id) so the registry table
    // remains the single source of truth — adding a second
    // Claude-auth-style provider later means adding a row, not editing a
    // branch. describeConnectShape consults this tag.
    authFlow: "claude-cli",
  },
  {
    id: "openai",
    label: "Codex",
    plan: "ChatGPT Plus / Pro",
    // ONLY the device-code flow works from a remote box. Every other ChatGPT
    // sign-in redirects to a localhost callback ON THE BOX, unreachable from
    // the user's laptop or phone: "Codex browser (legacy)" (localhost:1455)
    // and, since opencode 2.0.30, "Sign in with ChatGPT"
    // (`chatgpt-token-sharing`, 127.0.0.1:<random>/auth/callback). There is
    // deliberately NO generic "chatgpt" rule — it would pick one of those.
    // Matched by stable id first; the labels cover older/newer releases
    // ("ChatGPT Pro/Plus (headless)" → "Codex device code (legacy)").
    prefer: [
      { type: "oauth", id: "chatgpt-headless" },
      { type: "oauth", match: "device code" },
      { type: "oauth", match: "headless" },
    ],
    detect: [],
    console: null,
    docs: "https://openai.com/chatgpt/pricing",
  },
  // Kimi For Coding is ONE row. opencode 2.0.30 retired the single
  // `kimi-for-coding` integration (GET /api/integration/kimi-for-coding → 404)
  // and lists one per site, `regions` below; a key only works on the site that
  // issued it. The user never picks: the box finds the site that accepts the
  // pasted key (src/server/kimiRegion.mjs). So `id` is the row's stable wire id
  // (what every deployed client already sends), NOT an opencode provider id,
  // and `regions` are the providers the row stands for. Both report only an
  // API-key method (plus an env var), so it takes the generic API-key path:
  // `prefer` is empty on purpose, not an oversight.
  {
    id: KIMI_ROW_ID,
    label: "Kimi",
    plan: "Kimi For Coding",
    regions: KIMI_REGION_IDS,
    prefer: [],
    detect: [],
    console: "https://www.kimi.com/code/console",
    docs: "https://www.kimi.com/code/docs/en/third-party-tools/opencode.html",
  },
  {
    id: "opencode-go",
    label: "OpenCode Go",
    plan: "Go / Go Plus / Go Teams",
    // opencode offers only a key (and env) method for this provider — no OAuth —
    // so it takes the API-key form, like Kimi.
    prefer: [],
    detect: [],
    console: "https://opencode.ai/console",
    docs: "https://opencode.ai/docs/go",
  },
];

// Lookup by id. Mirrors findLauncher's shape exactly so the renderer can
// pattern-match against either without special-casing.
export function findSubscriptionProvider(id) {
  return SUBSCRIPTION_PROVIDERS.find((p) => p.id === id) || null;
}

// ---------------------------------------------------------------------------
// Auth-method resolution
// ---------------------------------------------------------------------------
//
// opencode's `GET /provider/auth` returns a per-provider array of auth
// methods, each `{ type, label, prompts? }`. The Codex headless method
// sits at index 1 today but opencode reorders freely across releases —
// matching by label + type is the only safe way to pick it. This is the
// standing rule from BET-308 ("never pass a literal method index") made
// into a function.

/**
 * Pick the best surviving auth method for `entry` from the array opencode
 * returned for this provider id. `methods` may be `null`/`undefined` (e.g.
 * Kimi reports `null` — there's no OAuth, only the API-key path).
 *
 * Selection rules, in order:
 *   1. `methods` null/undefined/empty → `null`. Caller treats null as
 *      "use the generic API-key path".
 *   2. Discard any method whose `prompts` array is non-empty. Multi-step
 *      prompt flows are out of scope for this epic (see BET-308). A
 *      provider whose only methods are discarded resolves to `null`.
 *   3. Walk `entry.prefer` in order. For each rule, return the first
 *      surviving method whose `type` equals the rule's `type` and either
 *      whose `id` equals the rule's `id` (when the rule has one) or whose
 *      `label`, lowercased, contains the rule's `match`, lowercased.
 *   4. Otherwise, fall back to the first surviving method with
 *      `type === "api"`.
 *   5. Otherwise return `null`.
 *
 * The returned `index` is the method's index into the ORIGINAL `methods`
 * array, not the filtered one — that is what gets POSTed to opencode.
 *
 * @param {object} entry     a SUBSCRIPTION_PROVIDERS row
 * @param {Array<{type:string,label?:string,prompts?:Array<unknown>}>|null|undefined} methods
 * @returns {{index:number, method:object}|null}
 */
export function resolveAuthMethod(entry, methods) {
  if (!methods || !Array.isArray(methods) || methods.length === 0) return null;

  const surviving = methods
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => !Array.isArray(m?.prompts) || m.prompts.length === 0);

  // Prefer rules first (in registry order).
  for (const rule of entry?.prefer ?? []) {
    const wantType = rule?.type;
    const wantId = typeof rule?.id === "string" ? rule.id : null;
    const wantMatch = String(rule?.match ?? "").toLowerCase();
    for (const { m, i } of surviving) {
      if (m?.type !== wantType) continue;
      if (wantId != null) {
        if (m?.id === wantId) return { index: i, method: m };
        continue;
      }
      const label = String(m?.label ?? "").toLowerCase();
      if (label.includes(wantMatch)) return { index: i, method: m };
    }
  }

  // Generic API-key fallback.
  for (const { m, i } of surviving) {
    if (m?.type === "api") return { index: i, method: m };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Connect shape
// ---------------------------------------------------------------------------
//
// The renderer needs to know which UI to render for a given provider:
//   "oauth-auto"    — paste-back flow where the user opens a URL on their
//                     own device and types a device code back. The renderer
//                     shows the URL + the "Enter the code shown on the page"
//                     input.
//   "oauth-code"    — paste-back flow where opencode returns a short code
//                     AND the auth URL. The renderer shows the code and the
//                     URL (the user can copy either). Same renderer UX as
//                     auto; the distinction matters for callers that want
//                     to know whether to display the inline code.
//   "api-key"       — the user pastes an API key into a password input.
//   "claude-login"  — Claude-specific (BET-354). opencode's anthropic
//                     auth-method has type "oauth" but the authorize URL is
//                     empty (Anthropic is a passthrough over
//                     ~/.claude/.credentials.json; the only way to write
//                     that file is to run `claude auth login` on the box).
//                     The renderer mounts a live terminal pane, extracts the
//                     OAuth URL from the stream, and lets the user paste the
//                     Anthropic callback code back. Resolved by
//                     `describeConnectShape` ONLY when the resolved oauth
//                     method has an empty url AND the registry id is
//                     "anthropic" — the explicit-id gate is what keeps the
//                     shape Claude-specific (BET-354: "Do not special-case
//                     Claude in the components — but the registry CAN
//                     special-case it because the policy lives here").
//
// Resolved by `describeConnectShape(resolvedMethod, authorizeResponse, id)`:
//   id === "anthropic" && resolvedMethod.method.type === "oauth"
//       && (oauthResponse?.url == null || oauthResponse.url === "")
//                                                         → "claude-login"
//   resolvedMethod == null                               → "api-key"
//   resolvedMethod.method.type === "api"                 → "api-key"
//   authorizeResponse?.method === "code"                 → "oauth-code"
//   otherwise                                            → "oauth-auto"

/**
 * @typedef {{ok:true, url:string, method?:string, instructions?:string} | {ok:false, error:string, detail?:string} | null | undefined} AuthorizeResponse
 */

/**
 * Pick the connect-card shape from the resolved method + opencode's
 * authorize response + the registry id.
 *
 * @param {{index:number,method:object}|null} resolvedMethod  result of resolveAuthMethod
 * @param {AuthorizeResponse} authorizeResponse               opencode's authorize response (ok/ok-false/null)
 * @param {string} [id]                                       registry id; gates the Claude-specific shape
 * @returns {"oauth-auto"|"oauth-code"|"api-key"|"claude-login"}
 */
export function describeConnectShape(resolvedMethod, authorizeResponse, id) {
  if (resolvedMethod == null) return "api-key";
  if (resolvedMethod.method?.type === "api") return "api-key";
  if (id === "anthropic" && resolvedMethod.method?.type === "oauth") {
    // opencode's anthropic authorize returns an empty URL because Claude
    // auth is a passthrough over `~/.claude/.credentials.json`. Route to
    // the live-terminal connect shape instead of pretending we got a URL.
    const url = typeof authorizeResponse?.url === "string" ? authorizeResponse.url : "";
    if (!url) return "claude-login";
  }
  if (authorizeResponse?.method === "code") return "oauth-code";
  return "oauth-auto";
}

// ---------------------------------------------------------------------------
// Status projection
// ---------------------------------------------------------------------------
//
// `status` action payload: one row per registry entry, marked connected
// based on opencode's `GET /provider` `connected[]`. Registry order is
// preserved — the renderer's connect card lists providers in the same
// order the registry declares them.

/**
 * @typedef {object} SubscriptionStatus
 * @property {string} id         provider id from the registry
 * @property {string} label      human label
 * @property {string} plan       the plan the user is paying for
 * @property {string|null} console  where to mint a key, or null
 * @property {string} docs       canonical setup doc URL
 * @property {boolean} connected  true iff id ∈ connected (a row with `regions`: any of them)
 * @property {string[]} [providerIDs]  only on a row that stands for several opencode providers (Kimi)
 * @property {boolean} managedExternally  true iff id ∈ externallyManaged — the
 *                             credential is owned outside Manta and a
 *                             Disconnect cannot be delivered
 * @property {string|null} managedBy  who owns the credential (registry value,
 *                             null when not externally managed)
 */

/**
 * @param {string[]} connected  the `connected[]` array from opencode's GET /provider
 * @param {Set<string>} [externallyManaged]  provider ids whose credential Manta does not own
 * @returns {SubscriptionStatus[]}
 */
export function subscriptionStatuses(connected, externallyManaged = new Set()) {
  const set = new Set(Array.isArray(connected) ? connected : []);
  const managed = externallyManaged instanceof Set ? externallyManaged : new Set();
  return SUBSCRIPTION_PROVIDERS.map((p) => ({
    id: p.id,
    label: p.label,
    plan: p.plan,
    console: p.console,
    docs: p.docs,
    connected: p.regions ? p.regions.some((r) => set.has(r)) : set.has(p.id),
    managedExternally: managed.has(p.id),
    managedBy: p.managedBy ?? null,
    ...(p.regions ? { providerIDs: [...p.regions] } : {}),
  }));
}

// ---------------------------------------------------------------------------
// OAuth callback classification (BET-1043)
// ---------------------------------------------------------------------------
//
// opencode's `oauth-auto` (Codex headless) callback BLOCKS for as long as
// the user takes to approve on the provider's device page, so the server
// fires it detached and reads its outcome back via the `oauth-status`
// action. This classifier turns the in-flight map entry into the wire
// payload. Pure — the caller owns the map and the clock.

// 15 minutes, matching the lifetime OpenAI gives a Codex device code. This
// used to be 5, which is SHORTER than the code is actually valid for — a
// first-time sign-in (open the link, log into ChatGPT, 2FA, then approve)
// routinely crosses 5 minutes, and the box would declare the attempt dead
// while the provider still considered it live. Never set this below the
// provider's own code lifetime: expiring first turns a working sign-in into
// an unexplained failure.
export const OAUTH_CALLBACK_LIMIT_MS = 15 * 60 * 1000;

/**
 * Classify an in-flight device-flow callback for the `oauth-status` action.
 * Pure — the caller owns the map and the clock.
 *
 * entry: {startedAt:number, state:"pending"|"ok"|"error", error?:string} | undefined
 * returns: {state:"pending"} | {state:"ok"} | {state:"error", error:string}
 */
export function classifyOauthCallback(entry, now, limitMs = OAUTH_CALLBACK_LIMIT_MS) {
  if (!entry) return { state: "error", error: "not_started" };
  if (entry.state === "pending" && now - entry.startedAt > limitMs) {
    return { state: "error", error: "expired" };
  }
  if (entry.state === "pending") return { state: "pending" };
  if (entry.state === "ok") return { state: "ok" };
  return { state: "error", error: entry.error || "failed" };
}
