# Owner review: B4, screens from opencode's database and the event stream (2026-12-20)

Brief: `docs/reviews/2026-12-20-fix-design-backend-speed.md` §4 and §B4 (on branch `unlimited-profiling-remaining-st`, commit d3f101b95).
Branch: `b4-faster-screens-conversations` @ **95116fefb**, merge-base origin/main 1ace8519a (0 behind). Read-only review; nothing on the branch was edited.

```
VERDICT: FIX FIRST (owner-loop wording: CHANGES)
COMMIT: 95116fefb   CORPUS: conversations parity run live, read-only (PASS, 0 of 12 agents differ, 47 conversations)
UNVERIFIED: whether a session-scoped read of an idle agent conversation keeps its folder's opencode location booted (F3);
            how many questions or permissions the wider Needs-you scope surfaces in a normal day (0 were pending when probed, F4)
CHANGES: F1, F2 (blocking); F3–F6 non-blocking
NEXT: @dev brief at the end; on return, send the branch to @tech-lead for owner review (round 2)
```

## What @dev claimed, and what I re-checked

| Claim | Re-checked | Result |
|---|---|---|
| Conversation list comes from one read-only DB query, HTTP fallback logs once | Code read (agents.mjs:8950-8990) + live parity run | Holds. The log line fires once per screen load while the DB can't be read, not once in total |
| Index rebuilt on every (re)connect, reconciled each minute | Code (index.mjs:2921-2928, 4035, 4107, 4163, 4171) | Wired. But see F2: the reconnect's pass can be a pass that started earlier |
| After a stream gap it answers "don't know" | Code + probes R2/R3 | True for gaps that happen *during* a pass; false for a pass that *starts* during the gap (F2) |
| A failed read never empties it | Code + probe R1 | True, and that is also the defect: a session that no longer exists counts as a failed read, so its ask is kept for ever (F1) |
| Reconcile reads each agent conversation and each running session, because the box-wide lists are scoped to one folder | Live probe + `chatQuestionRescue.mjs:62` (the same finding, recorded on Dec 17) | Agreed. Running sessions span 10 folders on the live box; the box-wide list can't see them |
| Permission rows: folder and title from one DB read | Code (agents.mjs:7793-7818) + test | Holds; per-session read only if the DB read fails |
| 14 mutations each turned a test red; full suite and typecheck green | Re-ran all 14 mutations on Freestyle (`/tmp/opencode/b4-proof.sh`), plus the related files, both suites and typecheck | Holds: every mutation applied and turned 1–3 tests red (none silent). See "Tests run" |
| Parity script not yet run | Ran it (below) | PASS |

## Parity (focus 5): MEASURED, live box, read-only, box Node v24.19.0

`node scripts/conversations-parity.mjs` from a detached checkout of 95116fefb with the live server's `node_modules`, 2026-12-20 18:06 UTC:

| agent | DB | HTTP | same |
|---|---|---|---|
| architect | 0 | 0 | yes |
| data-analyst | 1 | 1 | yes |
| delivery-lead | 1 | 1 | yes |
| dev | 1 | 1 | yes |
| gtm-strategist | 0 | 0 | yes |
| manta | 41 | 41 | yes |
| outbound | 1 | 1 | yes |
| product-designer | 1 | 1 | yes |
| product-manager | 0 | 0 | yes |
| reviewer | 0 | 0 | yes |
| seo-content | 0 | 0 | yes |
| tech-lead | 1 | 1 | yes |

47 conversations compared, **0 agents differ, PASS**. Timing: DB one query for 12 folders **16 ms** (169 ms first call of a process: worker start and DB open); HTTP 12 listings **1,418 ms** on a quiet pool.
The comparison is of the finished conversation list (same JSON), so the list iOS gets is unchanged. Independent case: the profile's Conversations tab and the "move the chat record off a deleted conversation" path read the same function (agents.mjs:8935, 9040, 9188), so they get the same data.

## Live probes (read-only GETs through the box's own opencode client)

- Box-wide question and permission lists: 0 and 0. Running sessions: **12, in 10 different folders** (3 in Manta's home, 9 in project worktrees). So the box-wide lists can't stand in for "all asks", as @dev says. Reading the 12 sessions' own lists, both kinds: 95 ms in total.
- Asking for a session that doesn't exist, the strict way the reconcile asks: **rejected with 404 `SessionNotFoundError`** (this is what makes F1 permanent).
- Live load right now (main, `[latency] oc-req` last minute): `rpc:agents:needs-you` **62** requests a minute, `rpc:agents:conversations` **129**, event pump 497. These are the baselines for the live check.

## Findings

### F1. Blocking (broken feature). A deleted session's question or permission stays in Needs you for ever. MEASURED
`src/server/pendingAsks.mjs:82-87` (the per-session read's catch). During the per-minute check, a session whose read fails keeps whatever the index held for it. A session that was deleted, or whose folder is gone, always fails: opencode answers 404 `SessionNotFoundError` (probed live), and for a gone folder the box answers from its own cache with the same error. So if the "session deleted" event is missed (any stream gap: opencode restart, stall, reconnect), the ask is kept at every check until manta-server restarts. Needs you shows a card that can't be answered (replying fails because the session is gone), and the box asks opencode about the dead session every minute, adding to the deleted-session 404 storm we already filed.
Probe R1 (5 checks after the gap): the ghost survives all 5, one 404 read each.
**What would pass:** "this session no longer exists" (404 session not found; a gone folder) is read as "no asks" for that session, and its held asks are dropped. A network error, timeout or 5xx still keeps them. Classify by the HTTP status or a typed error code, never by message text. Tests: R1 inverted (dropped at the first check), plus "a 5xx keeps".

### F2. Blocking (settled spec unmet: "a question's truth after a reconnect comes from the reconcile read"). A pass that started while the stream was down can vouch for the index. MEASURED
`src/server/pendingAsks.mjs:94` (a new request joins the pass already running) and `:103` (the pass vouches when no new gap happened during it). If the once-a-minute check starts while the stream is down, nothing marks that pass as untrustworthy. When the stream comes back, the reconnect's request joins it instead of starting a new pass, and the box treats the index as true. Any ask made between that pass's reads and the reconnect never arrives as an event and isn't in the reads, so it's missing from Needs you until the next successful check: 60 s, or up to about 6 min when the box backs off under load (5 skips allowed). Questions are also rescued by the missed-question sweep within about 2 min. Permissions have no second net.
Probe R3: trusted, ask absent. Probe R2 is the safe variant: a pass that started before the gap and is joined on reconnect leaves the index untrusted until the next minute. That's correct but slow (Needs you falls back to per-conversation reads for up to a minute after every reconnect).
**What would pass:** a pass vouches for the index only if the stream was connected when the pass began and no gap happened during it. A reconcile requested while a pass that can't vouch is running queues one fresh pass after it, rather than joining it. Tests: R3 (a pass started during the gap doesn't vouch; the reconnect's pass does, and finds the ask); R2 (the reconnect's own pass vouches without waiting a minute).

### F3. Should, not blocking (load, focus 2). Not a regression against the saturation work; one cheap cut available. MEASURED inputs, INFERRED estimate
- Has per-source limits and back-off. The check runs as its own named source (`pending-asks-reconcile`, visible in `oc-req`), at most 4 opencode requests at once (the poller's limit, plus its own pool of 4). It skips its turn whenever opencode's main pool has a queue, and runs anyway after 5 skips in a row. The reconnect pass runs under the reconnect source's limit.
- Volume: 2 reads × (7 agent conversations ∪ 12 running sessions) + 3 ≈ **35–40 requests a minute**, with or without anyone looking. It replaces the per-load reads of Needs you (62/min now) and Conversations (129/min now), so while a screen is open the net change is about **−150 requests a minute**. While nobody looks, it adds about 4% to the ~1,000/min background.
- The cut: agent conversations that have no turn running can't hold a pending ask. A pending ask holds its turn, the same principle the missed-question sweep is built on (`chatQuestionRescue.mjs:60-62`). Reading only running sessions plus the sessions already holding an ask gives about 27/min. It also stops reading idle agent-home conversations every minute. Those reads most likely keep (or re-boot) those folders' opencode locations, which is the memory growth B3 is chasing (INFERRED: a session-scoped read resolves its folder, since a gone folder answers `LocationNotFoundError`). Take it only if @dev confirms no agent-conversation ask exists without a running turn. Not required for merge.
- Later, not here: this check and the missed-question sweep read the same forms of the same running sessions (every 60 s and every 30 s). Merging them is a follow-up.

### F4. Should (report it, no code change). Needs you now shows asks from chats in every folder. INFERRED
On main, the "any other session" part of Needs you read opencode's box-wide lists, which only cover one folder. With the index it covers every folder: uncaptured questions and permission requests from project chats, worktree sessions, subagents of chats, and routine runs (routines also show their own "needs input" state). Job and trial sessions stay excluded. This is what main's code says it does ("every other session"), so I recommend keeping it. But it changes what the screen shows, the brief put that out of bounds, and @dev's report doesn't mention it. The lead should tell the user in the merge note. No pending asks existed at probe time, so I can't count them.

### F5. Nit (fallbacks, focus 3). Fallbacks are sound; one wiring gap in the tests. MEASURED (code), INFERRED (risk)
- Conversations: DB failure or 5 s budget → per-agent HTTP list, as #2040. Permission rows: DB failure → one session read each. Index not trusted → today's direct reads, made strictly so a failed read is never read as "nothing pending". All covered by tests.
- Gap: no test fails if `index.mjs` stops calling `invalidate` on disconnect, `observe` in the pump, or `reconcile` on connect. A dropped `invalidate` would make the index trusted across gaps with nobody noticing. Smallest fix: a wiring assertion in the existing index wiring tests, or move the three calls into one `attachToStream(oc)` in `pendingAsks.mjs` with a test.

### F6. Nit. iOS (focus 4): response shapes unchanged. MEASURED / INFERRED
Conversations: same JSON from both sources (parity). Needs you: the rows are built by the same code from the same record shapes (`questionFromForm` / `permissionFromV2` give the same fields from an event as from a list read), so the fields are unchanged (INFERRED from code). Only the rows present can differ (F4).

### Scale note (no action)
`sessionsInDirectories` scans the whole sessions table (no index on folder): 16 ms at 24k sessions, so about 160 ms at 10x, in the DB worker and off the main thread. Fine until then.

## Spec check (B4)

| Part | Status |
|---|---|
| Conversations from one DB query, HTTP fallback, internal and agent-of-folder filters kept | Met (parity PASS) |
| Questions and permissions from an event-fed index, rebuilt on connect, reconciled ≤ 1/min | Met in shape; the reconcile reads per session (justified deviation, F3); F1 and F2 are open |
| A question's truth after reconnect comes from the reconcile read | **Not met** (F2) |
| Count opencode calls per rpc, before and after | Before recorded here (62 / 129 per min); after = the live check |
| Parity script, 0 mismatches | Met (run by me) |
| Tests: add/remove on events, reconnect rebuild, a missed event fixed by the next reconcile | Met |
| Out of bounds: what the screens show | Changed in scope (F4), needs to be said |

Refuting my own spec: the brief assumed one box-wide read could reconcile the index. It can't, because opencode scopes those lists to one folder, which we had already recorded on Dec 17. @dev's per-session reconcile is the right correction, and the brief should have said so.

## Tests run

- Locally (box Node, a pure in-memory file, 0.2 s): `pendingAsks.test.mjs` 12/12 pass, plus my three probes R1–R3 (`pendingAsks.review.test.mjs`, kept outside the branch; text in the appendix). All three pass, which means each defect reproduces.
- Freestyle (`fs-run.sh mantaui … dev-manta-base`, `npm ci` then the runs), at 95116fefb plus the probe file:
  - related files (pendingAsks, the probes, agentReadsWiring, agentsChatTasks, dbTasksSessionsById, errorBodyContract, noWorkflowVocabulary): **82/82 pass**, the 3 probes included (each defect reproduces);
  - typecheck (three tsconfigs + eslint): **clean**;
  - server suite: **10,778 tests, 10,767 pass, 0 fail**;
  - full `npm test` (renderer + server) at 95116fefb: **12,270 tests, 12,256 pass, 0 fail, 14 skipped**;
  - the 14 mutations of @dev's report, one at a time: **14/14 red** (conv-db 2, pa-replace 3, the rest 1 each).
  - So @dev's "suite and typecheck green" holds. The two blocking findings come from paths no existing test covers.

## Brief for @dev (round 2)

- **To:** @dev. **Goal:** Needs you never shows a dead session's ask and never trusts a read made while the event stream was down.
- **Read first:** this review; `src/server/pendingAsks.mjs`; `fetchPendingList` in `src/server/opencode.mjs` (the gone-folder cache and the strict path).
- **Settled:** per-session reconcile (running sessions + held, agent conversations optional per F3); DB-first conversations; index shape and fallbacks. Don't reopen.
- **Build:**
  1. F1: the per-session read reports "session gone" (404 session not found, gone folder) as a typed outcome; the index drops that session's asks. Other failures still keep them.
  2. F2: a pass vouches only if the stream was connected when it started and no gap happened during it; a reconcile asked for while a non-vouching pass runs queues one fresh pass after it.
  3. F5: one test that fails if the disconnect, connect or event wiring is dropped.
  4. Optional F3 cut, only with the evidence that idle agent conversations can't hold an ask.
- **Out of bounds:** screen output, the conversations path, new caches, the interactive lane. No user-facing control or step.
- **Done when:** R1–R3 from the appendix pass with inverted expectations (ghost dropped; pass during the gap doesn't vouch; reconnect pass vouches and finds the ask); the related test files, server suite and typecheck are green on Freestyle (targeted while iterating, full once at the end); report lists the commit and each test.
- **Heavy runs:** Freestyle only (`~/.local/bin/fs-run.sh mantaui <worktree> '<cmd>' dev-manta-base`, background).
- **On return:** send the branch to @tech-lead for owner review.

## Live check after merge (the lead)

Within 30 min of deploy, from `[latency] oc-req`:
- `rpc:agents:conversations` → 0 requests per load (from 129/min).
- `rpc:agents:needs-you` → ≤ 2 per load (from 62/min).
- `pending-asks-reconcile` → about 30–40 a minute, never above ~4 in flight.
- Conversations p50 < 300 ms and p95 < 1 s; Needs you p50 < 300 ms.
- No "couldn't read the agents' conversations from opencode's database" lines.

Then one real ask: have an agent conversation run a command that needs permission. It must appear in Needs you within a few seconds and leave when answered. Restart opencode once: Needs you must still be right a minute later.
Within a day: agent-home location boots < 20 a day (opencode journal), against ~167.

## Appendix: probe tests (not on the branch)

```js
// R1: a session deleted during a stream gap keeps its ask for ever (probe asserts the bug)
// R2: the reconnect's reconcile joins a pass started before the gap → untrusted until the next minute
// R3: a pass started while the stream is down vouches for the index → an ask made in the gap is missing
```
Full text: `/tmp/opencode/b4/src/server/pendingAsks.review.test.mjs` at review time; reproduced in the review commit as `docs/reviews/2026-12-20-owner-review-b4-probes.test.mjs.txt`.
