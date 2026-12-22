# Accounts row: a plan used up until its reset (#108)

Mockup: `docs/screens/accounts-plan-hold/mockup.html` (Today / Proposed, light / dark).
Depends on #98 (commit 95dcadc1, "Hold a provider's whole account until the reset its quota refusal states"), not yet on main.

## Goal
When a provider says the whole plan is used up until a reset (#98's account hold), the Accounts row should say that, and when it comes back, in a form a person can read. Today it says "Rate limited · retry in 3720m".

Who: someone opening Settings > Accounts because Auto stopped picking a provider. Need: see that the plan is used up and when it returns, without doing arithmetic. Worked when: no row, register line or notification prints a wait over 59 minutes in minutes.

## The words (box-side, both clients show them verbatim)

| Case | Today | Proposed | Tone |
|---|---|---|---|
| Plan hold, window named (weekly) | Rate limited · retry in 3720m | **Weekly limit used up · resets in 2d14h** | warn (unchanged) |
| Plan hold, 5-hour | Rate limited · retry in 203m | **5-hour limit used up · resets in 3h23m** | warn |
| Plan hold, monthly (longest) | Rate limited · retry in 33360m | **Monthly limit used up · resets in 23d4h** | warn |
| Plan hold, window not named | Rate limited · retry in 2880m | **Plan limit used up · resets in 2d** | warn |
| Hold lifted (reset passed, or a success) | — | the row's normal text (reading, "Connected", …) | as today |
| Rate limit, under an hour | Rate limited · retry in 2m | unchanged | warn |
| Rate limit, an hour or more | Rate limited · retry in 95m | **Rate limited · retry in 1h35m** | warn |
| Custom endpoint row + register line | … retry in 1440m · HTTP 429 … | **… retry in 1d · HTTP 429 …** | as today |
| Needs-attention notification | opencode-go: Rate limited | **opencode-go: Weekly limit used up · resets in 2d14h** (same text as the row) | — |

Window label: the hold's stored window, capitalised, number windows hyphenated: `weekly` → "Weekly", `monthly` → "Monthly", `5 hour` → "5-hour", `N hours` → "N-hour"; null or anything else → "Plan".

Duration: the ladder the usage popover already uses (`formatResetDistance` in `src/renderer/chatUtils.ts`): `45m`, `2h10m`, `2d14h`, `2d` (hours dropped when zero). Under a minute: keep today's 1-minute floor ("retry in 1m" / "resets in 1m"). The box needs the same function: move it to `src/shared/` and import it from both sides rather than copying it.

## Must keep
- No new control, no layout change, row control precedence unchanged (a held plan keeps Disconnect; no "Try again").
- Tone stays warn for a hold: it clears by itself, nothing for the user to do. Red stays for states that need the user (out of credit).
- Health still outranks a usage reading (a held plan shows the hold, not "Weekly 100%").
- The row and the notification read the same words (the BET-1270 rule in `src/shared/providerHealthLabel.mjs`).
- Short rate limits read exactly as today.

## What it takes (for @dev)
- `accounts:health` today passes only `{state, retryInMs}` per provider. Add the hold's window when the provider's account record is an active hold (`exhausted` with `until` in the future), e.g. `quotaWindow: "weekly" | null`, plus a flag that it is a hold rather than a model rate limit. This only passes along data #98 already stores; nothing new is stored.
- `describeAccountState` (`src/server/accountsRowState.mjs`): hold → "<Window> limit used up · resets in <d>"; rate limit → "Rate limited · retry in <d>" with the ladder.
- `formatEndpointStateLine` (`src/server/accountsCopy.mjs`): same ladder for "retry in".
- Notification (`src/server/index.mjs`, provider-health needs-attention): use the row's text for a hold instead of the bare label. Check whether a hold fires that notification at all; if it doesn't, leave it alone.
- Update the 08-accounts parity spec lines that quote "retry in Nm" (`docs/superpowers/specs/2026-10-28-ios-desktop-parity/08-accounts.md` §882, §854).

## Acceptance
1. A Go weekly refusal with 2d14h left reads "Weekly limit used up · resets in 2d14h" in amber on desktop and iOS.
2. A hold whose window is missing reads "Plan limit used up · resets in …".
3. A 95-minute rate limit reads "retry in 1h35m"; a 2-minute one reads "retry in 2m".
4. No string anywhere in Accounts prints a wait of 60 minutes or more as minutes.
5. After the reset time, or after a success, the row shows its normal text on the next read.
6. The notification body for a hold matches the row text.

## Why relative, not "resets Mon 09:00"
The row text is computed on the box, which doesn't know the viewer's time zone; a clock time would be wrong for anyone not on the box's zone. Relative time is right everywhere and matches the "resets in …" wording in the usage popover.

## New concepts
None. "used up", "limit" and "resets in" are existing product words (background-work pause copy, usage popover); the hold and its window exist since #98. The only change is that the box now passes the stored window to the row.

## Open decisions
- Clock time beside the relative time ("resets in 2d14h · Mon 09:00"), like the usage popover. Needs the box to send the reset instant and each client (desktop, iOS) to format it. **Recommend: not now**; relative alone answers "when is it back". Revisit if users ask "what day is that".
