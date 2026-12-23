# Prompt-cache TTL setting and the stale-cache pill

Read this on demand: cacheTtl, 1h cache, stale-cache pill, cache_control. Moved out of the root AGENTS.md with the text unchanged,
except the first section below, which supersedes where it disagrees (Brief R1, `docs/specs/token-optimisation.md`).

## The lifetime is applied by the plugin, to every model (token savings 4a, 2026-12)

The plugin's `createCacheTtlPolicy` (`manta-claude-max/lib/cachePolicy.ts`) now answers for EVERY session, and never looks at the model:
a stored `"5m"` / `"1h"` → that lifetime on every breakpoint of every Anthropic request (so "1h everywhere" really is everywhere); nothing
chosen → conversation `"1h"`, everything else `"5m"`; an unreadable setting → leave the request as OpenCode built it. `"5m"` is written as no
`ttl` (`setBreakpointTtl(parsed, "5m")` strips it), so OpenCode's own breakpoints stay byte-identical and a stale per-model `"1h"` option cannot leak.
Why: the per-model `cacheControl` option below is written once per model OpenCode listed when Settings was saved; the 5.5 models were not in
that list, so a stored `"1h"` silently did nothing for them AND switched the per-session default off (0 of 8,587 requests asked for 1h).
The per-model writes (`syncCacheTtl`) are kept as they were (a box without the plugin still relies on them); the plugin's fold keeps ≤ 4 breakpoints.
Tests: `scripts/opencode-v2/claude-max.cachePolicy.test.mjs` ("the chosen lifetime reaches EVERY Anthropic model").

## Per-session default: 1 hour for conversations, 5 minutes for background work (Brief R1)

`AppConfig.cacheTtl` is now "what the user CHOSE". **Absent (or null) = never chosen**; a stored `"5m"` / `"1h"` is a choice and applies to
every session exactly as described below. While nothing is chosen the lifetime depends on the session, decided per session and fixed for its life
(`src/shared/cacheTtlPolicy.mjs` is the server's copy of the rule; `manta-claude-max/lib/cachePolicy.ts` the plugin's):

- **conversation** = no parent session and not marked `metadata.manta.internal` (and not a housekeeping agent) → **1 hour**. A chat, Manta-led or not, an
  agent's own conversation, the CTO conversation.
- **everything else** (background jobs, subagents, routine runs, one-shots, trials) → OpenCode's own 5 minutes, request bodies untouched, **until the session
  has paused**: once two of its request starts (per session and request kind) are more than 5 minutes apart, that request and every later one carry **1 hour**
  (spec `docs/superpowers/specs/2026-12-20-job-cache-1h-after-first-pause.md`: a job waiting on a long command came back to a cold cache and rewrote its whole prefix, 45 % of
  cache writes). The plugin stamps EVERY Anthropic request's start in a module-level, LRU-bounded (2,000) history (`createRequestHistory` in `cachePolicy.ts`), before and whatever the
  decision is, so a plugin reload (a config edit re-runs setup) keeps a switched session on 1 hour; only a process restart forgets it (the next pause switches it again). A
  stored choice and conversations are untouched; an unknown session or setting stays null. The box's copy follows: `streamInterp.mjs` marks a session paused at a step start more than 5
  minutes after the previous one, `opencode:cache` asks the box's history store whether the session ever paused (`sessionPaused` in `dbTasks.mjs`: assistant step times only), and judges it from the transcript (`sessionHasPaused` in `cacheTtlPolicy.mjs`) only if that read fails.
  Check it with `scripts/audit/tokens/runtime-report.mjs` section 8 (pause rewrites per 1,000 requests, weighted cost per request, sessions switched). Keep the 5-minute constant in step in `cachePolicy.ts` and `cacheTtlPolicy.mjs`.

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

## A system block never changes within a reply; the request fingerprint log (token spec, Brief R3)

Anthropic's prompt cache reads tools, then the system prompt, then the messages: a system block that appears, disappears or changes between
two requests of ONE reply rewrites the whole conversation (measured: 255 mid-reply losses a week broke exactly at the end of the system prompt).
So every block Manta adds in the `manta` plugin is DECIDED ONCE PER REPLY (a reply = the count of user messages with text) at its first model
request and carried unchanged by the rest of the reply, whatever its fetches would have said afterwards:

- `manta/lib/lead.ts` (lead brief, tracker notes, running work, the one-reply autonomy fallback): one decision per (session, reply); a failed ask
  reuses the session's last text byte-identical, else adds nothing for the whole reply (no retry in the middle of it); the next reply asks again.
  The `cache: false` rule and the brief's per-session cache are unchanged. `session.created` prefetches the brief so the first request has it; only a non-empty prefetched brief is kept (an empty one is asked again at the first request). A failed ask with no earlier brief to reuse is retried once (≤ 500 ms) within the first request of the reply, then held.
- `manta/lib/toolScope.ts` (the tool list, the FIRST block of the cached prompt): the same reply key (`lib/replyKey.ts`, shared with `lead.ts`; nothing else is shared). An "ask again" answer holds for the reply; a failed ask reuses the session's last applied list (tracker #151). Details: `agents-handoff-and-tasks.md`.
- `manta/lib/briefing.ts` (knowledge briefing): a failed fetch is retried once (≤ 500 ms) within the first request, then means "missed for this start" like a timeout; a compaction starts afresh.
- When the turns can't be counted (an event with no messages) each request decides for itself, as before.

**`manta-claude-max/lib/fingerprint.ts`** appends one content-free JSON line per Anthropic / OpenAI request (called once from `exchange.ts` `onRequest`; `record` only queues, the hashing and the write run from `setImmediate`, in order, after the hook returned)
to `~/.manta/request-fingerprints.jsonl` (0600, rotated at ~20 MB to `.jsonl.1`, ONE old file): time, session, provider, model, seat id / `live` / `none`,
hashes of the tools and of each system block (`sys`; as OpenCode built them, cache_control ignored; for OpenAI the leading `developer` message of `input`, not counted as a message; a WebSocket continuation sends none: `sys` is `[]` and the next full frame is compared with the last full one), the message count, the cache ttls sent, and `diff` = the first
section that differs from the session's previous request of the same kind (`model`, `seat`, `tools`, `system[i]`, `billing`, `messages` + `at`, `none`,
`start`). No text, no secret. `scripts/audit/tokens/runtime-report.mjs` section 7 joins it to the store's cache losses (`fingerprint-join.mjs`, session + time)
and counts losses per section: run `runtime-scan.mjs` then `runtime-report.mjs scan.json` on the box. Tests: `scripts/opencode-v2/request-fingerprint.test.mjs`,
`lead-plugin.test.mjs` ("R3"), `knowledge-plugin.test.mjs`, `scripts/audit/tokens/fingerprint-join.test.mjs`.

### Request log, token savings 7 (observation only)

The same line now also carries (see the header of `fingerprint.ts` for the full list): `at` + `tool` (the first differing message's index, and whether it
is a tool output: OpenCode pruning an old tool result), `out` (`{s, cr, cw, in}`: the response's cache result; the line is held until the response ends, at
most 10 minutes / 128 lines; `out` is present on any line whose response ended or was cut, with null counts where the response said nothing, e.g. an
aborted body or an OpenAI frame replaced by the next; a line whose end was never seen is written WITHOUT `out` at that age, on process exit (the plugin makes ONE recorder per process, shared by every location boot, with one `exit` listener: B3, `release-box-runtime`); OpenCode has no dispose hook for a plugin, and a kill -9 / crash loses the up-to-128 lines still waiting), `eff`, `agent`, `proc` + `gen` (process id and the count of recorders the process made: 1 in production, so a restart is the only `start` after earlier lines), `cmp` (compactions since the previous primary line), `par` (same-session requests still waiting), `from` + `mv` (seat left and the
server's `moveReason`, or `limit` / `auth` after a 429 / 401), `inc` (OpenAI continuation frame). No per-message hash is written on the line: the
per-message hashes live in the in-memory snapshot, the line only carries the verdict, so its size does not grow with the history.
**OpenAI primary requests travel over a WebSocket** (`experimental.ws.send` / `experimental.ws.receive` hooks; re-checked on OpenCode 2.6.7), which `http.request` never sees:
that is why only compaction / title requests were logged. The plugin registers the two frame hooks (each in its own try/catch: an unknown hook must never
stop the plugin) and, before them, `experimental.ws.handshake` (run before every request; tracker #63): it signs the Codex socket with the conversation's
assigned seat (same decision as the HTTP hook; the live login or no answer leaves the headers untouched, so the socket and its continuation are kept), and
the line names that seat, `live` when nothing was signed.
OpenAI's hidden reasoning is tied to the account that made it: when it is refused after an account change, `lib/codexReasoning.ts` leaves
the refused items out and has OpenCode retry the turn once; a usage-limit error frame drops the cached seat placement.
`runtime-report.mjs` section 7b counts the losses under a minute by cause label (`causeOf` in `fingerprint-join.mjs`).
