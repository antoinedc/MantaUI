# Fix design: the box's account/seat list takes 10–26 s, so Settings buttons look dead (#76) (2026-12-17)
Reviewed: `src/server/accountsManager.mjs` (`list`, `providerView`, `requireView`, `sessionSeat`), `src/server/accounts.mjs`
(`seatStates`, `resolveSeats`, `discover`, `claudeLiveIdentity`, `mirrorLive`), `src/server/seatTable.mjs`,
`src/server/seatAssignment.mjs` (seat table wiring, `seatTable` export), `src/server/accountsEvents.mjs`, `src/server/index.mjs`
(wiring), `src/renderer/AccountsCard.tsx` (`startConnect`), `src/renderer/accountsData.ts`, `src/renderer/App.tsx` (accounts refetch),
at `9ccf845c` (origin/main, includes #1946). Live evidence: the stall recorder log for 2026-12-17, the manta-server journal `[mem]` lines, and
a read of the live `accounts.json` for seat counts only (no secrets read).

**Choice: serve the seat list from the seat table already kept in memory, not from disk on every call (option B).** The box already
keeps every seat's state in memory, rebuilt every 10 s and on every change, because reading it from disk on demand was too slow for
request routing. The Settings list skips that table and redoes the whole disk-and-opencode read on every click. Point the list (and
the other read-only seat channels) at the table, and have the Connect button use the list the app already holds.

## Problem and root cause
**Behaviour.** Opening Settings → Accounts, or clicking Connect on Claude/Codex, waits on `accounts:list`. #1946 measured 10.2 s, 20.4 s
and 26.5 s on the live box. While Connect waits it shows nothing, so the click looks like it didn't register.

**Where it starts (CONFIRMED by code trace and an offline profile).** Each `accounts:list` call rebuilds both providers' seat states
from scratch (`accountsManager.mjs:206` `providerView` → `accounts.seatStates`, `accounts.mjs:1300`):
- it joins or starts **discovery** (`accounts.mjs:967`, at most every 60 s, single-flight — a list can also land on a discovery the
  background started): it lists seat folders, reads every seat's credential file, reads the live Claude login and may call Anthropic's
  profile API (10 s timeout, `accounts.mjs:81`), asks opencode for its credential list, rewrites the store, then mirrors live logins;
- then, for each provider, **`resolveSeats`** again (`accounts.mjs:1023`): the live identity (for Codex, one more opencode
  credential call), a mirror check for the live seat (another opencode call for Codex, plus file stat and reads), and one credential
  file read per seat (`accounts.mjs:1309`), **one after another**.

Profile with the live box's shape (10 Claude seats in 2 accounts, 1 Codex seat; harness committed as
`docs/reviews/2026-12-17-accounts-list-profile.mjs`, fake tokens, temp dirs):

| Call | Filesystem requests | opencode credential calls | Anthropic profile calls |
|---|---|---|---|
| list, discovery due (once a minute) | 96 | 5 | 1 (only when the live login's cache is stale) |
| list, discovery fresh | 41 | 2 | 0 |
| same view built from the in-memory seat table | **0** | **0** | 0 |

Every one of these waits for the box's main thread to come around. The live box today (stall recorder, 7,806 probes on 2026-12-17):
a trivial request to manta-server takes p50 0.05 s, **p90 1.1 s, p99 5.1 s, max ≥ 9.9 s**; a trivial request to opencode **p90 0.7 s,
p99 6.4 s, max ≥ 10 s**. The journal's `[mem]` lines show event-loop p99 0.2–1.4 s and max 1–7 s every minute; the process runs at
~111 % CPU. With 2–5 opencode round trips at those percentiles plus 41–96 sequential filesystem hops, 10–26 s is the expected outcome.
Offline, adding 1 s per opencode call alone takes a list from 13 ms to 2.0 s (warm) and 5.1 s (cold).

**HYPOTHESIS (the exact split between opencode waits, main-thread stalls and thread-pool queueing on the live box)** — not measured,
because this job may not use the box token or the opencode password. It does not change the choice: option B removes all three from
the click path. What would confirm it: the after-merge live check below (the same three calls drop to the box's plain request latency).

**What else holds it up.** The renderer refetches the list on every `accounts.updated` hint (a store change, a conversation placed —
36 in the last hour on the live box — and every usage reading), so each connected device triggers this full rebuild every minute or
two, adding to the load that slows it.

**Not this item.** The main thread being saturated (111 % CPU, multi-second stalls) is a separate problem, tracked as #57, #59 and #60.
This fix makes the seat list stop depending on it as much; it does not fix it.

## What exists
- **The seat table** (`seatTable.mjs`): the last `seatStates` answer for each provider, kept in memory. It is rebuilt at startup, every
  10 s, on every accounts store change, after a seat refresh, and when a seat folder changes on disk. Single-flight, keeps the previous
  table if a rebuild fails, has `get` (synchronous), `ready(provider, ≤3 s)` and `rebuild()`. It already exists **because** the request
  router hit this same slowness (its header: "Running that on the request path made the seat answer slower than the plugin's budget").
  `seatAssigner.seatTable` and `seatAssigner.refreshSeatTable()` are exported (`seatAssignment.mjs:1449-1451`).
- Readers of `accounts.seatStates` on demand: `providerView` (list, set-mode, set-active, rename, and the view returned by the other
  mutations), `sessionSeat` (`accountsManager.mjs:1210`), `removeSeat` (`:879`, which needs a fresh read because it picks a
  replacement), adding a Codex seat (`:972`), starting a re-sign (`:1087`) and the Codex re-sign (`:1133`), and two background health helpers (`index.mjs:900, 908`).
  The user-facing reads are the first two.
- Renderer: the accounts list is held in the app's store, loaded on connect and refreshed on every `accounts.updated`
  (`App.tsx:732-750`). Connect still awaits a fresh list for Claude/Codex (`AccountsCard.tsx` `startConnect`; #1946 skipped it only for
  key-only providers). Every other button in the card already shows "…" while its call runs.

## Options
| Option | Right on the failing case and its neighbours | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. Make the on-demand read cheaper (read seat files in parallel, cache the Codex live entry for a few seconds, never join a running discovery) | Cuts the hops, but each list still pays ≥1 opencode call and a round of file reads on a stalled main thread; still seconds at p90 | Still 2 opencode calls and ~40 file reads per click; more at 10x seats | Adds a second cache beside the seat table: two caches of the same thing that can disagree | M; more cache rules to keep right | No |
| **B. Read the seat states from the seat table** (memory); rebuild-and-wait only on the mutations that change seats; the table announces its own changes | List, mode, active seat, rename and session-seat become memory reads: 0 file and 0 opencode calls (profile: 0.8 ms) | One rebuild every 10 s already runs; none added. At 10x seats the click cost stays flat | Uses the existing seam built for this exact reason; one source of truth for "which seat is usable" for both routing and Settings | S–M; one new hook (table → `accounts.updated` when it changes) | **Yes** |
| C. Renderer only: never wait on the list (optimistic Connect, "…" everywhere) | Hides the wait on Connect, but Settings still loads its seat rows 10–26 s late, and each refresh still loads the box | None saved on the box | Doesn't touch the cause | S | Part of B (the Connect part), not enough alone |

No outside tool applies: this is in-process caching of the project's own state; the established answer is the cache the project already
built.

## Choice and why
B. It removes the disk and opencode work from every Settings read rather than shortening it, and reuses the table routing already depends
on, so Settings shows exactly what the router decides on. A (a second cache) is the wrong abstraction next to an existing one. C alone
leaves the slow load on Settings open. The Connect part of C rides along, because even a memory read waits p90 1.1 s on today's box.

## Build brief for @dev
Read the root `AGENTS.md` and `seatTable.mjs`'s header first. Heavy builds and full
test suites run on Freestyle VMs (`~/.local/bin/fs-run.sh`), never on this box; while iterating run only the related test files; run the
full check once at the end.

- **Build (server).**
  1. `createAccountsManager` takes an injected seat-state reader (e.g. `readSeatStates(provider)`), defaulting to today's
     `accounts.seatStates` so existing tests keep their behaviour. `providerView` and `sessionSeat` use it.
  2. In `index.mjs`, wire it to the seat assigner's table: answer `seatTable.get(provider)` when the table has the provider; otherwise
     wait `seatTable.ready(provider)` (its existing ≤3 s cap) and, if still not built, fall back to `accounts.seatStates(provider)`
     (cold start only).
  3. Mutations that change which seats exist or their credentials (a seat sign-in landing / confirm, remove, re-sign landing, the
     Codex re-sign paths) `await seatAssigner.refreshSeatTable()` before building the view they return, so their answer is never stale.
     Store-only mutations (mode, active seat, rename) don't need it: their change is in the store, which the view already reads fresh.
     `removeSeat` keeps its own fresh `seatStates` read for picking a replacement.
  4. The seat table announces its own changes: after a rebuild, when a provider's seats differ from the previous table on
     `seatId`, `live` or `usable` (not on `credential.expiresAt`, which changes on every token refresh), call an injected
     `onChanged(provider)` hook; `index.mjs` wires it to `accountsEvents.updated(provider)` (already throttled to 1/s per provider).
     This is what keeps a just-added seat from flashing "signed out" in another device's list.
- **Build (renderer).** Connect on Claude/Codex opens at once from the list the app already holds when that list has been loaded at
  least once since connecting, and refreshes it in the background. Only when it has never loaded does Connect wait — and then it
  shows the card's existing "…" busy state from the moment of the click. (The store needs a "loaded once" marker; an empty list is
  also a valid answer.) No new control, no new step.
- **Out of bounds.** No second cache of seat states. Don't touch the router, discovery, mirroring or the profile-call rules. Don't change
  the background health helpers (`index.mjs:900, 908`) or the usage poller. Don't change the throttle of `accounts.updated` or remove
  any of its triggers. No new Settings controls, toasts or wording. The main-thread saturation is #57/#59/#60, not this item.
- **Settled.**
  - Staleness: a read can be up to one rebuild old (≤10 s, plus any fs-watch / store-change rebuild sooner). That is what the router
    already acts on; Settings showing the same thing is correct.
  - The table lacks the router's temporary "auth failed" marks; today's list doesn't show them either. Leave as is.
  - A "Use this seat" / mode / rename answer must still show the change at once: it does, through the store.
  - If the table rebuild fails, the table keeps the previous answer (existing behaviour); the list shows that rather than an error.
- **Acceptance.**
  1. Unit (manager): with a reader that returns instantly and an `accounts` whose `seatStates` never resolves, `accounts:list`,
     set-mode, set-active, rename and session-seat all answer; `seatStates` is not called by them.
  2. Unit (manager): confirm/remove/re-sign wait for one table rebuild before answering, and their returned view contains the new
     seat state (a just-added seat reads "ok", not "signed-out").
  3. Unit (seat table): a rebuild that changes a seat's `usable` calls `onChanged(provider)` once; a rebuild that only changes
     `credential.expiresAt` does not; a failed rebuild does not.
  4. Wiring: cold start — before the table is built, the list waits at most the table's first-build wait and then falls back to the direct
     read (no hang).
  5. Renderer: Connect on Claude with the accounts list loaded and `accountsList` never resolving opens the connect flow at once (the
     #1946 test pattern, extended to Claude and Codex); with the list never loaded, the button shows "…" immediately and opens when the
     list arrives. Existing `AccountsReconnect` / `AccountsCard` tests stay green.
  6. Profile gate: extend `docs/reviews/2026-12-17-accounts-list-profile.mjs` (or an equivalent test) to call the manager wired to a seat
     table: 0 filesystem requests and 0 opencode calls per list call after the first table build, with the live box's shape (10 + 1 seats).
  7. Independent neighbour (not the trigger): `accounts:session-seat` (the seat badge popover, fired on every conversation move) gets the
     same 0-I/O result without any change of its own beyond the reader.
- **Size:** S–M, one PR. Server and renderer parts can land together.

## After merge: the live check (lead)
With the box token, from the box: time `accounts:list` 10 times over a few minutes (`curl -w %{time_total}` on `POST /rpc/accounts:list`),
plus the same number of a trivial RPC as the baseline. Pass: the list's p50/p90 is within ~100 ms of the baseline's (it is now a memory read;
whatever remains is the box's own stall, #57). Before: 10.2 / 20.4 / 26.5 s (#1946). Also: open Settings → Accounts and click Connect on
Claude — the sign-in card or "…" appears immediately.

## Decisions for the user
None needed. (The Connect change uses the card's existing "…" busy state; no new control or step.)

## Unverified
- The live split between opencode waits, main-thread stalls and thread-pool queueing inside the 10–26 s (see HYPOTHESIS above).
- How often the live seat table rebuild itself takes long; it runs in the background either way.
