# Fix design: a machine's calls to Claude left without the login (2026-12-25)
Reviewed at main 0ddd9d2d. Choice: check from inside the machine that the login is put in, before any work is given; if not, use the existing path back to the box. Also stop the add-on from giving up the placeholder for good.

## Problem and root cause
The login did not expire. A task machine only holds a fixed placeholder; Freestyle's edge swaps in the real login on each call. In the task that failed the calls reached Anthropic **without that swap**.

| What reaches Anthropic (measured 25 Dec, no real login used) | Its 401 text |
|---|---|
| The placeholder of `scripts/worker/snapshot/provision.sh:43` | `Invalid bearer token` (the 11:42:56 error) |
| No login header | `x-api-key header is required` (the 11:43:43 error) |
| A bad login in the real format | `OAuth access token is invalid.` (never seen in the log) |
| An expired real login (journal, 24 Dec 01:14) | `OAuth access token has expired…` |

- **Not put in, both times: CONFIRMED** by the texts. The edge adds the header also when the call has none (Freestyle docs, read 25 Dec; same in our trial), so the second error too means the edge did nothing.
- **Why the second error differs: CONFIRMED in code and offline.** After one 401 the add-on marks the token dead (`exchange.ts:716-717`, `!proxy` only) and signs nothing more. The engine keeps running between rounds (`manta-worker.service`, `KillMode=process`; `src/worker/index.mjs:269`), so the next round inherits that. Run `evidence/machine-login-2026-12-25/placeholder-retired.mjs`: call 1 placeholder, calls 2 and 3 no header.
- **Nothing checks the swap.** `edge.mjs` `checkRules` reads the rule's names back from Freestyle's API, never whether a call from the machine gets the login.
- **Why Freestyle missed it: NOT ESTABLISHED.** 13 fresh machines with a made-up token and an echo service, about 890 calls when new and 450 after pause, login change and wake: 0 without the login (`edge-timing.mjs`). After a login change the old one was still used for up to 2.4 s (docs: about 5 s). The real case spans 47 s, so it is not that delay. Candidates: the machine reached Anthropic directly (its firewall allows the internet, and the docs say an older DNS answer can bypass the edge), or the edge did not have the rule.

## It came back on 26 Dec (server journal, added when building this)
- 18:09:18 machine ready; 18:09:53 first turn failed: 401 `Invalid bearer token`.
- 18:10:36 round 2 ready; 18:10:53 failed: 400 `Third-party apps now draw from extra usage, not plan limits...`.
- 18:11:35 round 3 ready; 18:11:50 the same 400. The task was marked failed.

Likely reading, **not proven** on the machine: by round 2 the login was being added again, but the add-on had given up the placeholder after the 401, so it no longer signed or shaped the call. The edge then put a real login on a call that did not look like Claude Code's, hence the 400. The code does this: after the 401, a box with no seats finds no identity and sends what the engine built (`cacheOnly`), with no billing line, tool prefix or subscription headers. So change 2 (the variable prevents `markDead`) is needed, not a nicety: with it the call after a 401 is signed and shaped exactly as the first (test `claude-max.test.mjs`).

## What it is not
- **"the login can't be read"** (269 lines since 24 Dec 11:00): every one falls within 80 s of a server start. The seat table is still loading (`seatAssignment.mjs:1154`, "warming"), it is retried and works. The failed task started 27 minutes after the last start. Harmless, no change.
- **"the coordinator could not do that"** since 05:00 today: 15 lines, each with "no machine within 20 s" in the coordinator's own log. Those tasks ran on the box.

## How often
1 task (2 failures) against at least 291 machine runs seen in the journal in 25 hours. The journal shows no other such 401 since 18 Dec. Rare, but it ends the task, and can hit any task on a Freestyle machine.

## A user's own server (#486)
Not exposed to this. There the call goes to a local proxy that swaps the login or refuses the call itself, and a refused placeholder is not given up (`exchange.ts:717`; tested in `claude-max.test.mjs`, "a refused placeholder is not a dead login"). Separate limit: if the box can't send a renewed login before the old one ends, a long task there gets a 401. Not seen; no work proposed.

## Options
| Option | Failing case and neighbours | Cost | Verdict |
|---|---|---|---|
| Check inside the machine before the worker starts | Catches a machine whose swap is missing at start or wake, whatever the reason | One refused-as-empty call per start, no tokens; well under 1 s expected | **Chosen** |
| Resend after the 401 | Only helps if the swap appears within seconds; here it was still missing after 47 s | Small | No |
| Close direct access to Anthropic in the firewall | Only if the bypass is the reason, which is unproven; the rules can only allow | Rework of every machine's network | No |
| Keep the placeholder after a 401 | Alone it does not cure this case; without it the machine stays unusable once the swap works | One condition | **Chosen, with the check** |

## Brief for @dev
**Goal:** a task never starts on a machine whose calls leave without the login, and one refused call does not spoil the machine for its next round.
**Read first:** this note; `src/coordinator/machines/{freestyle,edge,machines}.mjs`; `exchange.ts` lines 70-83 and 700-735.

**Build**
1. `src/coordinator/machines/freestyle.mjs` (command text beside `HOSTS` in `edge.mjs`): for the Anthropic host only, run one check on the machine with its own `client.exec`:
   - in `start`, before the enrol command; in `wake`, after `startVm` and before `systemctl start manta-worker`.
   - `POST https://api.anthropic.com/v1/messages` with the body `{}`, the placeholder as bearer, and the headers `anthropic-version` and `anthropic-beta: oauth-2025-04-20`. Any 401, or no answer, is a failure; any other status passes. Up to 3 tries, 2 s apart, each with a short time limit.
   - On failure throw `the model login is not added to this machine's calls`, with the HTTP status and the address the call went to (`%{remote_ip}`). Never headers or the body sent.
   - No new handling: `acquire` and `resume` already discard the machine (or pause it again if it holds unsaved work), and the task goes to the box.
2. `scripts/worker/snapshot/manta-worker.service`: `Environment=MANTA_CLAUDE_LOGIN_AT_EDGE=1`. In `exchange.ts`, that variable also prevents `markDead`, as `proxy` does. Nothing else of the proxy's behaviour applies. Images rebuild by themselves: the service file is part of their key (`images.mjs:53`).

**Out of bounds:** login renewal, `remoteJobs.mjs`, the own-server provider, failed-task recovery (#565), the 20 s limit, the "can't be read" lines, any new user-facing text or control.

**Tests** (each must fail on main where it covers new behaviour)
- `machines.test.mjs`: check fails at start → machine deleted, worker never started, error names the cause; check fails at wake → worker not started, and a machine with unsaved work is paused again, not deleted; passes on the second try → starts once. The order test at line 199 gains the check.
- `edge.test.mjs`: run the real command against a local stand-in: 401 fails, 400 passes, no answer fails, and the output holds no header.
- `claude-max.test.mjs`: with the variable, the call after a 401 still carries the placeholder; without it, today's behaviour (test "a live token that got a 401 is never used again") is unchanged.
- Related files only while iterating; the full check once at the end, on a VM.

**Before the PR, on one `dev-mantaui-` machine:** the check fails with no login rule and with a made-up login. Report the time it adds.
**Run when built** (`login-check.mjs`, two real machines, no real login): fails on both with a 401. No rule: `Invalid bearer token`. Made-up login: `OAuth access token is invalid.`, so the edge did put it in. The check is one command of 0.31 to 0.38 s (an empty one: 0.2 s).

**Report:** branch, commit, results, deviations. **On return:** send the branch to @tech-lead for owner review.

## Live check (lead, after release)
- First: one real Claude task on a machine, then a follow-up round on it. Both must run. This is also the only proof that a **good** login passes the check: if every machine is refused, revert.
- Then for a week: no `Invalid bearer token` or `x-api-key header is required` in the journal for a machine's session. If the new error appears, its address says whether the machine bypassed Freestyle; take that to Freestyle.

## Decisions for the user
None.

## Unverified
- Why Freestyle missed the swap, and whether it was already missing before the first call. If it can start mid-task, the check does not prevent it; change 2 then lets a next round work once the swap is back.
- That the second round ran on the same machine: that is what the code does, but the machine's record was not read (access to Manta's state folder was refused).
- That a good login answers `{}` with something other than 401 (expected 400; not tried, since it needs a real login).
