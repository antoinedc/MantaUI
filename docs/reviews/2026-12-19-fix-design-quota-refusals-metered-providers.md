# Fix design: quota refusals of Codex, Kimi and Claude (#109) (2026-12-19)

Reviewed: `src/server/quotaRefusal.mjs`, `endpointHealth.mjs`, `endpointAttempts.mjs` at 95dcadc1d (#98, branch
`needs-build-a-provider-s-quota-r`, not yet on main); `seatLimitSignal.mjs`, `usageStopEnroll.mjs`, `usageStopper.mjs`,
`usage.mjs`, `routingServices.mjs`, `src/shared/modelRouter.mjs`, `src/shared/marginalCost.mjs`, `seatAssignment.mjs`
at d5fec20ca.

**Choice: do NOT extend #98's refusal-text account hold to Codex, Kimi or Claude. Make every refusal of a provider
that has a usage meter refresh that meter at once (today only seat providers do).** The meter is already the
authoritative, seat-aware and model-aware source of "this plan is used up until X"; the only real gap is Kimi,
whose meter is not refreshed on a refusal.

## Problem and root cause

The router learns that a plan is used up from two sources:

1. **The usage meter** (Claude, Codex, Kimi, plugin account readers). Polled every 10 min
   (`usage.mjs` POLL_MS). A window at 100% with a reset makes the router drop the provider until that reset
   (`marginalCost.mjs:189-193` → `modelRouter.mjs:173`). It is already right at the two granularities that matter:
   - **seats**: the provider figure is exhausted only when every seat is (`usage.mjs:193-196`, aggregationPolicy);
     each seat's own reading steers seat placement;
   - **models**: a window scoped to one model ("7d · Fable") only excludes that model (`applicableLiveWindows`).
2. **The refusal text** — #98, Go only, because Go has no meter. It parks the *whole providerID* in the account
   register (`endpointHealth.mjs:613-627`).

On a refusal, `seatLimitSignal.mjs:46` forces a fresh meter reading (30 s debounce) — **but only for `claude` and
`codex`** (`SEAT_PROVIDERS`, line 17). Kimi falls through: its refusal only puts the one model on the 2-minute
rate limit (`endpointHealth.mjs:557`, clamp floor `usage.mjs:227`), the meter stays stale for up to 10 min, and
Auto re-picks Kimi every ~2 min until the next poll lands. CONFIRMED by reading (and pinned by
`seatLimitSignal.test.mjs:112`, which asserts Kimi gets nothing).

For Claude and Codex the issue as filed is mostly already handled: refusal → forced meter refresh → the reading
shows 100% → the router excludes until the stated reset, per seat and per model. CONFIRMED by reading; not
confirmed against live records (see Unverified).

Why #98's mechanism must not be copied: the account register is keyed by providerID. Claude seats share
`anthropic` and **Codex seats share `openai`** (Codex is a seat provider too, not only Claude). A refusal on
seat A would park seat B, which still has room; a model-scoped Claude cap would park every Claude model. It would
also be a second classifier of the same wordings `usageStopper.mjs` STOP_STRINGS already holds.

## Options

| Option | Right on failing + neighbouring cases | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. Add Codex/Kimi/Claude recognisers to `quotaRefusal.mjs` (account hold) | Kimi yes. Multi-seat Claude/Codex: wrong (parks seats with room). Model-scoped caps: wrong. | No extra calls | Second copy of STOP_STRINGS; a hold that disagrees with the meter | M; two sources of truth to keep in step | Reject |
| B. Seat-keyed account hold (register keyed by seat + model) | Right, eventually | No extra calls | Rebuilds what the meter + seat assigner already do | L | Reject |
| C. Any metered provider's refusal refreshes its meter now | Kimi fixed; Claude/Codex unchanged (already right); seats and model caps right by construction; Go keeps #98 | ≤1 extra usage tick per provider per 30 s, only after a refusal (inputs: existing 30 s debounce; refusals are rare) | Plugs into the existing limit-signal seam | S | **Choose** |

## Choice and why

C fixes the class "a refusal arrives before the next meter reading" for every metered provider, reusing the one
path Claude and Codex already use. The rule it sets: **where a meter exists the meter decides; the refusal text
decides only where there is no meter (Go).** A trades seat and model correctness for a Kimi fix; B rebuilds the
seat assigner.

## Build brief for @dev

- **Build:** in the limit-signal handler, split "refresh the meter" from "seat steps". Any adapter that has a
  usage adapter (claude, codex, kimi, and the plugin account readers when they ever emit a signal) gets the same
  debounced refresh; only seat providers get mark-limited + reconsider. `refreshInBackground` follows the same
  rule. Update the existing Kimi test (`seatLimitSignal.test.mjs:93,112`) to the new behaviour.
- **Guard the rule:** a test that real Claude, Codex and Kimi refusal errors (wordings from STOP_STRINGS, status
  429, Codex's `x-codex-primary-reset-after-seconds` header) give **no** account hold from `quotaRefusalOf`, and a
  comment at the top of `quotaRefusal.mjs` stating the rule (meter wins where it exists).
- **Out of bounds:** no new recognisers in `quotaRefusal.mjs`; no change to the account register; no change to
  the 2-min endpoint clamp; no new setting, control or UI step; no new usage-endpoint call path (reuse the
  poller tick).
- **Settled:** a plain 429 with no quota wording also refreshes the meter (same as Claude/Codex today — cheap
  and debounced). The endpoint's 2-min limit stays as the short-term guard while the refresh runs. Meter-lag
  (refusal while the meter reads <100%) is not fixed here; it is a measured follow-up.
- **Acceptance:**
  1. Kimi 429 "You've reached your usage limit for this billing cycle" → one meter refresh within the debounce;
     with the Kimi window at 100% the router reports Kimi not usable, `resetsAt` = the window's reset.
  2. Three Kimi refusals within 10 s → one refresh.
  3. Independent case (Codex, two seats): refusal on seat A, A at 100%, B at 40% → `openai` models stay routable,
     the conversation moves to B (existing behaviour, must not regress).
  4. Independent case (Claude model cap): Fable-scoped weekly window at 100% → Fable excluded, Opus routable.
  5. Go (#98) behaviour unchanged: existing `quotaRefusal` / `endpointHealth` tests green.
  6. Targeted tests only while iterating (`seatLimitSignal`, `usageStopEnroll`, `quotaRefusal`, `endpointHealth`);
     full check once on a Freestyle VM before merge.
- **Size:** S. Depends on #98's branch being merged first (this design reasons from its code).

## Decisions for the user (recommendation first)

1. Accept that Claude and Codex need no account-level hold: the meter already holds them, per seat and per model.
   (Recommended.) The alternative (A) parks healthy seats.

## Unverified

- Real-record triage: this job could not read the box's attempt and health stores (sandbox permission), so the
  count of repeated 429s per provider is not established. Before or right after merge the lead should count, read
  only, refusals per provider in `~/.manta/endpoint-attempts.json` over the last 7 days and how many followed a
  refusal on the same provider within 10 min (the re-pick symptom).
- That Kimi's usage endpoint reads 100% at the moment Kimi refuses (HYPOTHESIS; the meter could lag, e.g. a
  5-hour cap enforced before the meter shows it). Acceptance 1 uses a fixture; the live check confirms it.
- Kimi usage endpoint rate limits: unknown; exposure bounded by the 30 s debounce.

## Live check after merge

On the next real Kimi (or Codex/Claude) quota refusal: within ~1 min the Accounts row shows the plan at its limit
with the reset time, and the attempts store shows no further attempt on that provider (or that seat) before the
reset, except on another seat with room.

## Addendum 2026-12-19 (after merging main)

OpenCode Go gained a usage meter (#1942), so "Go has no meter" above no longer holds. It changes nothing in the
decision: Go's refusal states its reset, so #98's account hold stays (the stated reset and the meter agree), and the
Go refusal now also forces the debounced meter refresh like the other metered providers. Claude, Codex and Kimi still
get no account hold; the guard test in `quotaRefusal.test.mjs` pins that and fails if a provider is added to the stop
wordings without being placed on one side.
