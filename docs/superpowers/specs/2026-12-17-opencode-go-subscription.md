# OpenCode Go as a connectable subscription

Date: 2026-12-17. Status: draft spec for review. Author: @product-manager.
User ask: "build and ship an opencode go integration so a user can connect a sub and use it (alongside anthropic/openai/kimi)".
User-approved UX: a "connect a subscription" flow alongside the existing providers. Nothing else is approved; extra controls are listed under Open questions, not in scope.

## 1. Problem

A user who pays for OpenCode Go ($10/month for Go, $40 for Go Plus, $20/member for Go Teams) can't use it from Manta today. Settings → Accounts lists three subscriptions only: Claude, Codex and Kimi. To use Go they'd have to edit opencode's config by hand on the box. Even then Manta wouldn't show its usage, couldn't stop and resume a conversation at Go's cap, and Auto wouldn't know when Go is close to its limit.

**Outcome:** a user connects Go from Settings → Accounts with one key. Its models then appear in the picker, in the subagent list and in Auto's candidate set. Its 5-hour, weekly and monthly meters show in the usage surfaces, and its cap behaves the way the Kimi cap behaves today.
**Guardrails (must not get worse):** connecting, disconnecting or a Go failure leaves Claude, Codex and Kimi untouched. The Go key is never logged, echoed or stored by Manta.

## 2. What OpenCode Go is (fetched 2026-12-17)

| Fact | Value | Source |
|---|---|---|
| Plans | Go $10/mo, Go Plus $40/mo, Go Teams $20/member/mo. Paid models share one allowance. | opencode.ai/docs/go |
| Limits | 5-hour window = 20% of the monthly allowance. Weekly = 50%, resets Monday 00:00 UTC. Monthly resets each billing month. | opencode.ai/docs/go § Usage limits |
| At the cap | Requests are blocked. Free models keep working. With **Use balance** turned on, Go bills the workspace's pay-as-you-go balance instead of blocking (Go Teams starts with it **on**). | opencode.ai/docs/go § Usage beyond limits |
| Cap error | HTTP 429. Body: `{"error":{"type":"GoUsageLimitError","message":"Go usage limit exceeded"}}`, with `metadata.limitName` (e.g. `monthly`, `weekly`) and a `retry-after` header. | opencode PR #60284 and issue reports via web search; the opencode 2.0.30 binary maps this to the generic `provider.quota` / `provider.rate-limit` error (no `provider.go-limit` string in the binary, checked) |
| Auth | Bearer API key: a personal Console API key (`oc_sk_…`) from a workspace subscribed to Go, or a service-account key. Missing or invalid key → 401. A key Go doesn't cover → 403 `EntitlementError` "OpenCode Go subscription required." | opencode.ai/docs/go § Usage, opencode.ai/docs/console/harnesses § Get an API key |
| Inference | Base URL `https://opencode.ai/inference/go`. `/openai/v1/chat/completions`, `/openai/v1/responses`, `/anthropic/v1/messages` and `/google/v1beta/…`. Every text model works on every API (Console translates). | opencode.ai/docs/console/harnesses § Base URLs |
| Usage endpoint | `GET https://opencode.ai/inference/go/v1/usage`, same Bearer key. Returns `usage.{rolling,weekly,monthly}.{status: ok\|rate-limited, percent 0–100, resetsAt ISO}`. | opencode.ai/docs/go § Usage |
| Models | About 33 in opencode's catalogue for `opencode-go` on this box (GLM, Qwen, DeepSeek, Kimi K3, MiniMax, MiMo, Grok 4.7, GPT-6 Luna, Claude Haiku 5.5, Gemini 4 Argon contributor, several `-free` models). The wire format is per model: most use the OpenAI-compatible API, and some use Anthropic (Qwen, MiniMax, Claude Haiku) or Google. The list changes often. | `~/.cache/opencode/models.json` on the box (models.dev data) |
| Client rules | "Designed for OpenCode and other coding agents". Clients must send typical coding-agent traffic, their own user agent and a stable `x-opencode-session`. | opencode.ai/docs/go § Where can I use it? |
| How opencode connects | Provider id **`opencode-go`** ("OpenCode Go"), package `@ai-sdk/openai-compatible`, env `OPENCODE_API_KEY`. In pinned **2.0.30**, `GET /api/integration/opencode-go` offers **only** `{type:"key"}` and `{type:"env"}`, so there is no OAuth for Go. (The separate `opencode` integration has a device OAuth, "OpenCode Console account", but that is the pay-as-you-go Console provider, not Go.) opencode 2.0.30 already sends `x-opencode-session` and `x-opencode-client` on every model request. | live `GET /api/integration/opencode-go` on the box's opencode 2.0.30; strings in the pinned binary |
| ToS | Services are for "your own internal use". You may not resell or make "any account, API key, credentials … available to any third party". | opencode.ai/legal/terms-of-service (version effective 2026-11-25) |

**ToS reading.** Manta runs opencode itself, on the user's own box, with the user's own key, for the user's own work. That is the use Go is built for, and the traffic is opencode's own (its user agent and session headers). The usage call is the documented "show them in your own client" endpoint. No ToS blocker. Two limits stay:
- A box shared by several people with one Go key would breach "third party". This is the user's responsibility; no product change.
- Manta must never send the key anywhere but opencode's credential store and the usage endpoint.

## 3. How Manta connects subscriptions today (the pattern to reuse)

- **Registry.** One table lists the connectable subscriptions: Claude, Codex, Kimi. Each row has an id (= opencode provider id), a label, a plan, an auth-method preference, a console link and a docs link. Adding a provider is meant to be a row, not a feature (spec `docs/subscription-providers.md` §4.1).
- **Connect flow.** One shared connect card with one server channel (status / start / code / key / disconnect). The server reads opencode's auth methods and picks one. A provider with only a key method gets the **API-key form**: one password field plus a "Get a key" link to the registry's console URL. **Kimi uses this path.** On success the card restarts opencode and polls until the provider is connected.
- **Credential storage.** The key goes straight into **opencode's own credential store** (`POST /api/integration/{id}/connect/key`). Manta keeps no copy. The server returns only ok/error and never logs the key. Readers (usage) fetch it back from opencode's store on each call.
- **Connected state.** Read from opencode's credential store, not from opencode's in-memory provider list. Disconnect deletes the credential and restarts opencode, so its models leave the picker.
- **Usage.** One code adapter per provider (Claude, Codex, Kimi) returns windows (session / weekly / monthly: percent, reset time) and `exhausted`. Credit accounts (OpenRouter) use a JSON descriptor instead, but the descriptor requires a balance field, so it doesn't fit a plan with no balance. The poller feeds the composer usage dial, the Accounts rows, alerts and the router.
- **Seats.** Claude and Codex have **seats** (several accounts per provider). When one seat hits a limit, its conversation is moved to another seat. Kimi has **no seats**: one key, and its row says "Disconnect and Connect again with a new key" as the recovery path.
- **At the cap.** A per-provider table of refusal wordings plus a meter check ("is this provider at 100% right now?") decides that a failed turn was **stopped by a plan limit**. The conversation is then recorded as stopped and is **resumed automatically** ("Keep going" on the same model) once every window of that provider is back under its limit. Only providers in that table take part. Today that is Claude, Codex and Kimi.
- **Models and approval.** Every model of a connected provider appears in the model picker and in the subagent list, **ticked by default**. The user unticks to opt out (the hidden-from-main and deactivated-for-subagents lists). Deprecated models are off unless opted in.
- **Auto.** Routes only within the ticked set. A subscription account is priced near zero while its windows have room. It is ranked lower when scarce (≥ 90% with a reset more than 24 h away) and dropped when exhausted. Health states (unauthorized, rate-limited, forbidden) exclude a provider or endpoint.
- **opencode config.** Built-in providers such as `opencode-go` need **no** `opencode.jsonc` block: the credential alone makes opencode load the provider from its bundled catalogue. Manta keeps one writer for `opencode.jsonc` and must not add a Go block.
- **Hard-coded provider lists** that every new subscription must extend: auth-banner labels, the accounts focus id, the key-only provider check, the usage-dial label, the alert label and the background-work label. The router never names a provider.

**Side finding (not this spec):** on the pinned opencode 2.0.30, `GET /api/integration/kimi-for-coding` answers "Integration not found". The catalogue has `kimi-code-plan-global` / `kimi-code-plan-cn` instead. The Kimi row may not connect on 2.0.30. Before reusing an id, check it against the live opencode, not the registry. This deserves its own bug check.

## 4. Appetite

One PR, about 2–3 days of build plus the e2e. The appetite rules out:
- OAuth or device sign-in for Go;
- seats (several Go keys);
- a Go-specific screen;
- turning Use balance on or off from Manta;
- a new descriptor format.

## 5. Scope

**In**
1. A fourth registry row: id `opencode-go`, label "OpenCode Go", plan "Go / Go Plus / Go Teams", console `https://opencode.ai/console`, docs `https://opencode.ai/docs/go`. It connects through the existing API-key form, like Kimi.
2. A usage adapter for `opencode-go` that reads `/inference/go/v1/usage` with the stored key. It returns rolling (5 h, kind `session`), weekly and monthly windows, shortest first, with kind `subscription` and `exhausted` when any window reports `rate-limited` or 100%.
3. A Go entry in the stop/resume refusal table, so Go conversations stopped at the cap are recorded and auto-resumed the same way as Kimi's.
4. Go added to the hard-coded label and id lists (§3, last bullet) so banners, the dial, alerts and Accounts name it "OpenCode Go". It's key-only like Kimi, with no seat panel.
5. An e2e against the pinned opencode 2.0.30 with a mocked Go endpoint (§10).

**Out (no-gos)**
- **OAuth / "Sign in with OpenCode".** opencode 2.0.30 offers no OAuth for `opencode-go`. The Console account OAuth connects a different provider (pay-as-you-go `opencode`), which would mean a different product and possible surprise billing.
- **Seats for Go.** Go Teams already gives each member their own allowance under their own key. Multi-key placement would copy the Claude/Codex seat machinery for a $10 plan. Revisit if users ask.
- **Toggling Use balance from Manta.** No Console API exists for it (PR #60284), and it would be an unapproved control.
- **The free `opencode` (Zen) provider** that is already enabled on the box with a public key. It's a separate product.
- **Decision and embedding endpoints.** Not chat models.
- **Quality data for Go's model families in Auto.** Unknown families already fall back to the router's structural score (see Accepted limits).

**Accepted limits**
| Case | What happens | Why acceptable |
|---|---|---|
| Use balance is on (default on Go Teams) | At the cap, Go keeps answering and bills the workspace balance. Manta's meter reads 100%. Auto stops choosing Go (exhausted → dropped). A hand-picked Go model keeps running and keeps billing. | The billing choice is the user's, made in Console. Auto never spends past the cap on its own. |
| Most Go models are unknown to Manta's model guide | Auto scores them structurally (context, tools, price), not by family benchmark. | Same as any new provider today. Better scores are their own task. |
| Contributor or free models that need a workspace privacy setting (Beam Contributor, LongCat, DeepSeek regions) | If the setting is off, Go refuses them. The endpoint is marked forbidden and Auto skips it. A hand-picked one shows the provider's error. | The models stay listed, as they are in opencode. Hiding some by default would be a new behaviour (Open question Q2). |
| The 5-hour window hasn't started | Go reports `rolling` resetting "five hours from now" at 0%. Manta shows 0% with that reset. | Correct per the docs. |
| A stopped conversation's reset is weekly or monthly | It stays stopped until that reset (up to weeks), exactly like a Kimi weekly stop. | Same as the existing behaviour. The user can switch model by hand. |
| A key that is valid but has no Go subscription | The connect succeeds (opencode doesn't check keys). The first usage read gets 403, and the row shows the provider error state (§7 US-4). | The provider has the same weakness for Kimi. The usage read is the first real check. |

## 6. Options

1. **API key through the existing form, like Kimi (chosen).** It's the only Go auth opencode 2.0.30 offers. Zero new UI.
2. **Device sign-in through the `opencode` Console integration.** Rejected for v1: it connects the pay-as-you-go provider, not `opencode-go`, and 2.0.30 doesn't link the two.
3. **Custom endpoint (Settings → Custom endpoints) pointing at `/inference/go/openai/v1`.** Already possible today, but it's wrong:
   - no usage meters and no cap handling;
   - Anthropic- and Google-format models break when forced through the OpenAI-compatible path;
   - the user hand-ticks about 30 models.

   It stays the fallback if this ships late.

## 7. User stories

**US-1 (P1) Connect**
- Given Go isn't connected, when the user opens Settings → Accounts, then an "OpenCode Go" row sits with Claude, Codex and Kimi, showing plan "Go / Go Plus / Go Teams" and a **Connect** button. The same applies in onboarding's provider step wherever the other subscriptions appear.
- When they press Connect, then the existing API-key form opens with a "Get a key" link to `https://opencode.ai/console`.
- When they paste a key and submit, then opencode restarts. The row turns connected within the existing 30 s poll, and Go's models appear in the composer model picker grouped under "OpenCode Go".
- And: the key doesn't appear in any Manta log, response, config file or `opencode.jsonc`. No `opencode-go` block is written to `opencode.jsonc`. Claude, Codex and Kimi rows are unchanged.

**US-2 (P1) Use it**
- Given Go is connected, when the user picks a Go model (e.g. `opencode-go/glm-5.3`) and sends a turn, then the turn streams a reply.
- Given Go is connected, when the user opens the subagent model list, then every non-deprecated Go model is listed and ticked, like Kimi's models after connect. Auto may choose one when the user hasn't unticked it.
- And: requests carry opencode's own `x-opencode-session` header (no Manta change needed; verified in e2e).

**US-3 (P1) See usage**
- Given Go is connected, then within one usage poll the composer usage dial (when Go is the session's provider) and the Go row show three meters: 5-hour, weekly, monthly, each with percent and reset time, shortest first.
- Given the usage endpoint fails (network or 5xx), then the row keeps its last reading marked stale, as for the other providers. It never shows 0%.

**US-4 (P1) Error states**
- Given a key Go rejects with 401, then within one poll the row shows the existing "needs to reconnect" state, plus the key-only hint "Disconnect and Connect again with a new key" (as Kimi). A turn on a Go model shows the existing auth banner naming "OpenCode Go".
- Given a key whose workspace has no Go subscription (403 EntitlementError), then the row shows the provider's own message ("OpenCode Go subscription required.") and Auto stops choosing Go models (forbidden).
- Given the user submits an empty key, then the form refuses it with the existing message, and nothing is written.
- And: in none of these cases does a Claude, Codex or Kimi conversation change model or stop.

**US-5 (P1) The cap**
- Given a conversation on a Go model, when Go answers 429 `GoUsageLimitError`, then the conversation is recorded as **stopped by a plan limit** (same card and wording pattern as a Kimi stop). When the Go meter shows every window back under its limit, it resumes once with "Keep going" on the same Go model.
- Given Go reports any window `rate-limited` / 100%, then Auto doesn't choose a Go model for new turns. At ≥ 90% with a reset more than 24 h away, Go is ranked below other candidates.
- And: a 429 that isn't a Go usage limit is a momentary throttle and doesn't enrol. Neither does a free-model limit (`FreeUsageLimitError`) or a 403 `EntitlementError`.

**US-6 (P1) Disconnect**
- Given Go is connected, when the user presses Disconnect, then opencode's `opencode-go` credential is deleted and opencode restarts. Go's models leave the picker and the subagent list, and its meters disappear.
- And: the user's tick choices for Go models are kept (the same opt-out lists), so reconnecting restores them.

**Compared with Codex seats at the cap.** Codex with several seats moves the conversation to another seat and keeps going. With one seat, or all seats exhausted, it is stopped and resumed at reset. Go has no seats, so it always behaves like Codex with all seats exhausted, and like Kimi today.

## 8. Requirements

- **FR-001** The registry lists OpenCode Go as the 4th row (after Kimi) with the values in §5 In-1. Status, connect and disconnect go through the existing channel. No new RPC.
- **FR-002** The connect shape for Go is the API-key form. Go must resolve to it **without a warning in the box log**: today a key-only method is first tried as OAuth, fails, and falls back with a warning. Kimi has the same path; fix it for both or for Go only.
- **FR-003** The Go key lives only in opencode's credential store under `opencode-go`. Manta reads it only to call the usage endpoint and never logs it.
- **FR-004** A Go usage reader calls `GET https://opencode.ai/inference/go/v1/usage` with `Authorization: Bearer <key>`:
  - It maps `rolling` → session (5 h), `weekly` → weekly and `monthly` → monthly, shortest first, with percent and resetsAt.
  - It sets `kind: "subscription"`, and `exhausted` when any meter is `rate-limited` or ≥ 100.
  - A non-2xx answer reuses the shared HTTP-error shape: 401 → unauthorized, 403 → forbidden with the provider's message.
- **FR-005** The stop/resume table gains a Go entry.
  - Positive matches (case-insensitive): `GoUsageLimitError` or "go usage limit". When `limitName` is present in the body, the window is named from it (5-hour → session, weekly, monthly); otherwise none.
  - Negatives: `FreeUsageLimitError`, `EntitlementError`, "overloaded".
- **FR-006** Every hard-coded provider label/id list in §3 names Go "OpenCode Go". It's treated as key-only with no seat panel.
- **FR-007** No `opencode.jsonc` write for Go. No new setting or control.

## 9. Technical approach (high level)

- Registry row + adapter (a code adapter in the Kimi shape: the account descriptor requires a balance, which Go doesn't have) + stop-table entry + label lists. No change to the router, the model list, or approval logic: they already follow "connected provider + subscription snapshot".
- **Provider id is `opencode-go`** (live-checked on 2.0.30). The usage adapter id (the namespace for usage, stop and alerts) is `opencode-go` too. Don't invent a short alias.
- Contract pinned for the mock (§10):

  `GET /inference/go/v1/usage` → 200 `{"usage":{"rolling":{"status":"ok","percent":30,"resetsAt":"<ISO>"},"weekly":{…},"monthly":{…}}}`, or 401 with no body, or 403 `{"type":"error","error":{"type":"EntitlementError","message":"OpenCode Go subscription required."}}`.

  Inference 429: header `retry-after: 3600`, body `{"type":"error","error":{"type":"GoUsageLimitError","message":"Go usage limit exceeded"},"metadata":{"limitName":"weekly"}}` `[NEEDS CLARIFICATION: exact envelope; reports differ on where metadata sits. Match on the type and message strings, not the structure]`.

## 10. Test plan

**Unit (each a single test file, run locally; full suite once on a Freestyle VM before PR):**
- Registry: four rows in order. `opencode-go` resolves to the API-key shape from methods `[{type:"key"},{type:"env"}]` with no warning.
- Usage adapter, with injected `readKey` and `fetchImpl`:
  - the ok payload → 3 windows, shortest first;
  - `rate-limited` → exhausted;
  - 401 → unauthorized error;
  - 403 → forbidden with the message;
  - no key → inactive, no fetch.
- Stop table:
  - `GoUsageLimitError` with weekly → enrol weekly;
  - 429 without that type → limit signal only, no enrol;
  - `FreeUsageLimitError` and `EntitlementError` → never enrol.
- Label lists: Go shows as "OpenCode Go" in the auth banner, the dial and alerts. It's key-only, and the seat id is undefined.

**E2E against pinned opencode 2.0.30 (new `scripts/opencode-v2/opencode-go.e2e.mjs`, run on a Freestyle VM):**
1. Start the sandbox (`sandbox.mjs`, isolated HOME and XDG, random port) with the pinned 2.0.30 binary.
2. Start a local mock Go server. It serves `/inference/go/openai/v1/chat/completions` (streams "one"), `/inference/go/anthropic/v1/messages` (streams "one"), `/inference/go/v1/usage` (configurable) and a switch that makes inference answer the 429 above.
3. Load a harness-only plugin, modelled on `harness-openai-redirect-plugin.ts`, that rewrites `opencode.ai/inference/go/*` requests to the mock. It records headers and drops the real Authorization header after recording that it was present.
4. Through Manta's provider-auth channel (pointed at the sandbox via the existing API-base seam), check:
   - `status` → Go not connected;
   - `key` with a fake key → ok, then restart and poll → connected;
   - the model list contains `opencode-go/*`.
5. Run one turn on an OpenAI-format Go model and one on an Anthropic-format Go model. Both stream a reply. The mock saw `x-opencode-session` and an `Authorization: Bearer` on each.
6. Usage adapter against the mock: 3 windows. Flip usage to `rate-limited`: exhausted, and `listRoutableModels` + router exclude Go.
7. Flip inference to the 429: the turn's error, run through the stop classifier, enrols. Flip usage back to ok: the resume engine sends one "Keep going" on the same model.
8. `disconnect` → the credential is gone, opencode restarts, and `opencode-go/*` is absent from the model list.
9. Assert the fake key string appears in none of the box log files captured by the harness.

**Live check (once, by a human with a real Go key; recorded on the PR):** connect, one turn, meters match the Console's Go page, disconnect.

## 11. Libraries considered

| Need | Chosen | Considered | Why |
|---|---|---|---|
| Talking to Go models | opencode 2.0.30's bundled provider (`opencode-go`, `@ai-sdk/openai-compatible` / anthropic / google per model) | Manta-side SDK, custom endpoint | opencode already speaks every Go wire format and sends Go's session headers. Nothing to add. |
| Usage HTTP call | Global `fetch`, as the Kimi adapter does | — | One GET. No library warranted. |
| Test mock server | `node:http`, as the existing `mock-anthropic.mjs` / `serve-json.mjs` do | — | Already in the harness. |

No new dependency, so no package numbers to fetch.

## 12. Design

There's no new screen. @product-designer only needs to confirm that the 4th Accounts row and the three-meter popover read correctly with Kimi's row shape. Optional; @dev can mirror Kimi directly.

## 13. Risks

1. **Go's cap error and usage payload change often** (Go launched recently, and the docs and PRs moved within weeks). Mitigation: match on type strings, not structure, and the meter check still enrols when the wording drifts.
2. **About 30 models flood the picker and Auto.** This is how every provider behaves today (opt-out). Auto may favour cheap Go models over Claude/Codex because a subscription prices near zero, which could change output quality silently. Mitigation: the quality floor per agent tier. Watch it in the routing deck (`npm run routing:deck`) after connecting.
3. **Use balance spends money past the cap** on hand-picked Go models. Mitigation: Auto drops exhausted Go. The row's "at limit" state makes the cap visible. A spend warning is a new control (Q3).
4. **A newer opencode may move Go to OAuth or rename ids.** The registry resolves methods by type at runtime, so a key method still works. Re-check the id at the next opencode bump.

## 14. Open questions

- **Q1 (blocking for "ship"):** is the user's Go subscription available for the live check? Recommendation: yes, one Go key for the one-time live check, then disconnect.
- **Q2 (not blocking):** should Go's `-free` and `contributor` models (which may train on prompts) be unticked by default? Recommendation: no for v1. That's the existing opt-out behaviour, and changing the default is a new rule the user hasn't approved. Revisit if the user wants it.
- **Q3 (not blocking):** should Manta warn when a Go model keeps answering past 100% (Use balance on, so it's billing)? Recommendation: not in v1. It's a new control or notice, and needs approval.

Assumptions:
- `[NEEDS CLARIFICATION: exact 429 envelope]`, see §9.
- The Go key works for both inference and `/v1/usage` (the docs say "the same key").

## 15. Hand-off

- **Goal:** connect OpenCode Go from Settings → Accounts with an API key. Its models are usable in the picker, the subagent list and Auto. Its 5-hour, weekly and monthly meters show, and its cap stops and resumes conversations like Kimi's.
- **Must keep:**
  - one `opencode.jsonc` writer, with nothing written for Go;
  - the key only in opencode's credential store, never logged;
  - no new controls, settings or RPC channels;
  - the router stays provider-name-free;
  - Claude, Codex and Kimi behaviour unchanged.
- **Acceptance criteria:**
  1. Accounts shows an "OpenCode Go" row (plan "Go / Go Plus / Go Teams") with Connect, after Kimi.
  2. Connect opens the existing API-key form with a "Get a key" link to opencode.ai/console. No warning is logged when it resolves.
  3. After a valid key: connected within 30 s, and `opencode-go/*` models are in the picker and the subagent list (ticked).
  4. A turn on an OpenAI-format and on an Anthropic-format Go model each stream a reply on the pinned 2.0.30 (e2e).
  5. Three meters (5-hour, weekly, monthly) with percent and reset, shortest first. A failed read shows stale, never 0%.
  6. A 401 shows the reconnect state with the key-only hint. A 403 shows "OpenCode Go subscription required." and Auto skips Go.
  7. A 429 `GoUsageLimitError` enrols the conversation as stopped and resumes once on the same model when the meters recover. A plain 429, `FreeUsageLimitError` or `EntitlementError` never enrols.
  8. With any Go window exhausted, Auto picks no Go model.
  9. Disconnect removes the credential, the models and the meters. Tick choices persist across a reconnect.
  10. The fake key string appears in no captured log (e2e). No `opencode-go` key appears in `opencode.jsonc`.
- **Accepted limits:** §5 table.
- **Spec:** `docs/superpowers/specs/2026-12-17-opencode-go-subscription.md`.
- **How to check:** the unit tests in §10, then `scripts/opencode-v2/opencode-go.e2e.mjs` on a Freestyle VM (`~/.local/bin/fs-run.sh`), and the full suite once on a VM before the PR. No builds or full suites on the dev box. Run the routing deck after a live connect.

Left out on purpose: OAuth sign-in, Go seats, Use-balance controls and spend warnings, the free `opencode` (Zen) provider, and model-quality data for Go's families.
