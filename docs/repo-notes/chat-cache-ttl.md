# Prompt-cache TTL setting and the stale-cache pill

Read this on demand: cacheTtl, 1h cache, stale-cache pill, cache_control. Moved out of the root AGENTS.md with the text unchanged,
except the first section below, which supersedes where it disagrees (Brief R1, `docs/specs/token-optimisation.md`).

## Per-session default: 1 hour for conversations, 5 minutes for background work (Brief R1)

`AppConfig.cacheTtl` is now "what the user CHOSE". **Absent (or null) = never chosen**; a stored `"5m"` / `"1h"` is a choice and applies to
every session exactly as described below. While nothing is chosen the lifetime depends on the session, decided per session and fixed for its life
(`src/shared/cacheTtlPolicy.mjs` is the server's copy of the rule; `manta-claude-max/lib/cachePolicy.ts` the plugin's):

- **conversation** = no parent session and not marked `metadata.manta.internal` (and not a housekeeping agent) → **1 hour**. A chat, Manta-led or not, an
  agent's own conversation, the CTO conversation.
- **everything else** (background jobs, subagents, routine runs, one-shots, trials) → OpenCode's own 5 minutes, request bodies untouched.

How it is applied: the `manta-claude-max` plugin (`createExchange({ cacheTtlFor })`) asks `cacheTtlFor(sessionID)` on every Anthropic request.
`createCacheTtlPolicy` returns `"1h"` only when the stored setting is "never chosen" (read from `<state home>/.manta/config.json`, mtime-cached) AND the
session record (`ctx.session.get`, read once per session) is a root, non-internal session; otherwise null. `normalizeCacheControlBody(raw, ttl)` /
`transformBody(raw, env, ttl)` then give every block-level breakpoint that ttl AFTER the existing fold (`setBreakpointTtl`): same ttl everywhere, count
unchanged (≤ 4). A body that still carries a top-level `cache_control` (an explicit "1h" pick) is left to the fold. **Unknown → leave the request as OpenCode
built it**: a missing/garbled setting read, a failed session read, no session id. Works with and without seats (the unsigned/API-key path calls
`normalizeCacheControlBody` too). Nothing is written to opencode's config for the default; no restart.

The pill: the box predicts staleness per session with the same rule (`streamInterp.mjs` `cacheTtlFor`, `rpc.mjs` `opencode:cache`), so a conversation's
pill warns after 1 hour and a job's after 5 minutes (until the session kind is known it reads 5 minutes, then re-emits). Cache frames already carry `ttlMs`;
the renderer reads nothing new. The optimizer's measured-vs-configured TTL check is skipped while nothing is chosen (`configured` is null).

**The stored "5m" trap, and the one-time migration.** `config:get` used to copy opencode's live value into the mirror whenever they differed, and opencode's
unset state reads "5m", so on every box that had run a desktop the mirror held a "5m" nobody picked (the older "1h"→"5m" default correction wrote more).
`migrateCacheTtlChoice` (`src/shared/configMigration.mjs`, once, marker `cacheTtlChoiceMigrated`, run by `local.mjs` getConfig) therefore DROPS a stored "5m"
and keeps a stored "1h"; `config:get` no longer writes "5m" for an absent mirror; a fresh config carries the marker. A deliberate "5m" picked after the migration
sticks. Cost: an explicit "5m" chosen before the migration is read as never chosen. The Settings control shows neither option selected while nothing is chosen
(store `cacheTtl: null`); the sidebar's age tint reads that as 1 hour. `config:update {cacheTtl: null}` returns to never chosen (opencode's key removed), and desktop Settings → "Reset all settings" sends exactly that (the entry's `resetValue: null` in `settingsSchema.ts`; the Modified dot treats null/absent as unmodified).
Not changed: the iOS client (its generated schema carries no `resetValue`, so its Reset all still writes the default "5m", an explicit choice; it shows the "5m" option and tints ages at 5 minutes) and the usage-resume view (reads the stored value, 5 minutes when absent).

<!-- from "## Chat-mode windows" -->

**Stale prompt-cache — a warn-toned context pill plus a block in its
popover.** There is no separate cache pill in the composer footer any more;
staleness is surfaced entirely by the SessionHeader context pill (BET-415
moved it into the header with the rest of session state). Anthropic's prompt
cache has a sliding TTL (5m default, 1h opt-in via `cache_control.ttl`).
When the session has been idle past the TTL, the next user message re-bills
the entire cached prefix as `cache_creation_input_tokens` (full rate + 25%
for 5m, 2× for 1h). The SessionHeader `ContextPill` (`SessionHeader.tsx`)
renders when stale by flipping its pill tone from neutral to `warn` and, in
the popover, showing a "cache went stale … clearing saves Nk tokens" block
with a **Clear session** button. The warn state matches when:
`!running && idleMs >= ttlMs && cachedTokens >= STALE_CACHE_MIN_TOKENS`
(5k). The TTL is **NOT set by MantaUI** — MantaUI only predicts staleness
from `AppConfig.cacheTtl` ("5m" | "1h", default **"5m"**, in Settings).

**cacheTtl is a REAL setting — it changes what Anthropic is asked for, not
just what the pill predicts (BET-1336).** opencode stamps its own cache
breakpoints `{type:"ephemeral"}` with **no `ttl` field**, so left alone
Anthropic applies its default 5-minute TTL — measured on the wire:
`usage.cache_creation.ephemeral_5m_input_tokens: 4421`,
`ephemeral_1h_input_tokens: 0`. That is why **"5m" is the default and is
expressed as the config key being ABSENT**.

**"1h" is applied by writing a per-model `cacheControl` into opencode's own
config** (`provider.<id>.models.<model>.options.cacheControl =
{type:"ephemeral", ttl:"1h"}`; V2 loads it as
`providers.<id>.models.<model>.settings.cacheControl`, either spelling is
read), which V2 turns into a **top-level** `cache_control` on the request. The
machinery is `selectCacheTtlTargets` / `planCacheTtlOps` / `syncCacheTtl` /
`readCacheTtl` in `src/server/providers.mjs`, driven from the `config:update`
and `config:get` channels in `rpc.mjs`.

What the implementation depends on (change any of them and this breaks):

1. **The top-level `cache_control` is ADDED to opencode's own breakpoints (V2),
   and Anthropic allows only 4 per request.** A tool-bearing request is already
   at 4, so a raw 1h makes it 5 and Anthropic answers HTTP 400 "A maximum of 4
   blocks with cache_control may be provided. Found 5." The **`manta-claude-max`
   plugin folds it in** (`normalizeCacheControl` in
   `docs/opencode-plugins-v2/manta-claude-max/lib/body.ts`, run after its other
   body rewrites): when both a top-level and block-level breakpoints exist it
   drops the top-level one and gives its ttl to every block-level one (same ttl
   everywhere, so Anthropic's "1h must not follow 5m" ordering holds); with no
   block-level breakpoints the top-level one is left alone; unparseable bodies
   pass through. **1h is only safe on tool turns while that plugin is loaded.**
   Harness proof: `scripts/opencode-v2/cache-breakpoints.e2e.mjs`.
2. **"5m" REMOVES the key**, never writes `ttl:"5m"` (absent keeps opencode's own
   default breakpoints).
3. **The option is per-MODEL** (provider-level settings are not passed through),
   so the setting fans out over the Anthropic-SDK models V2 lists
   (`ANTHROPIC_PACKAGE_RE` on `GET /api/model`'s `package`). The target set is
   exact; anything else would be a stray option.
4. **Writes AND removals hot-apply** — a config-file edit + `POST
   /api/location/reload`, never a restart — so 1h→5m no longer ends in-flight
   turns, `syncCacheTtl.restarted` is always false, and the Settings control has
   no confirm dialog (its help text no longer warns about a restart).
5. **Reconciliation has a DIRECTION rule.** manta's stored value is the user's
   INTENT, opencode's config is the mechanism. On read (`config:get`), stored
   "1h" with opencode unset is APPLIED; any other disagreement adopts opencode's
   value into the mirror, because a read must not silently rewrite opencode's
   config.

<!-- from "## Chat-mode windows" -->

The predicate (`computeStaleCache`), TTL → ms (`selectCacheTtlMs`), and
"last assistant completion" selector (`selectLastAssistantCompletion`)
are pure + tested in `chatUtils.ts`. ChatPanel runs a 10s
`setInterval` (gated on `!running && lastCompleted != null &&
cachedTokens >= min`) to re-evaluate the predicate over time without
remounting; same pattern as the RunningIndicator's 1s elapsed-time tick
but coarser since staleness is a 5-min / 1-hr scale.

