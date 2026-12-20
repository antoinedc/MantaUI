# Owner review: B1, profiling without a budget + on-demand capture (2026-12-20)

```
VERDICT: FIX FIRST (CHANGES, one blocking item, small)
COMMIT: 90cfb38c2968d7437e637b7dc13cd85bce2806cc (branch b1-profiling-with-no-budget, 0 commits behind origin/main, merge-base 1ace8519a)
SPEC: docs/reviews/2026-12-20-fix-design-backend-speed.md §1 and brief B1 (commit d3f101b95)
RAN: Freestyle VM (fs-run, dev-manta-base, Node v26.13.0, 8 vCPU/16 GB): the 5 related test files (38/38 pass);
     a load harness (1.9 GB heap, busy main thread, 3000 distinct functions) with 300 s @ 250 µs captures at worker caps 512 and 128 MB,
     a 60 s @ 1000 µs capture at 128 MB, and a capture after the worker has died. Harness: not committed (review-only, /tmp).
UNVERIFIED: prod numbers (prod runs Node v24.19.0 with a far larger code base, so its profiles have more nodes); Cloudflare's timeout (library entry, 5 days old, one source).
```

## What @dev claimed, and what I re-checked

| Claim | Re-check | Result |
|---|---|---|
| Cooldown, start gap, daily cap gone | Read every changed line; grep of the five files + docs for cooldown / cap / gap / keep | Holds. Only refusals left: disk (file only, sampling still logged) and `busy` (one inspector session, settled in the spec) |
| Disk: 5 GiB floor, 64 MiB/file, 512 MiB folder | Read `cpuProfile.mjs` write + trim; test with 600 × 1 MiB | Holds (see below) |
| 5% warning | Read `noteStartCost`; test under fake clock | Holds; one line/hour, never refuses; counts capture starts too |
| Routes behind the box token, 409 busy | Read gate and mount in `index.mjs`; ran route + watchdog tests | Holds |
| Worker cap 128 → 512 MB "untested" | MEASURED (below) | Safe, but not needed |
| Full suite green, typecheck from output | Not re-run (full suite is the lead's pre-merge check); related tests re-run: 38/38 | Related tests MEASURED green |

## Spec conformance (B1)

| Spec item | State |
|---|---|
| Drop `cooldownMs`, `dailyCap`, `keep`; add `maxTotalBytes` 512 MiB; `maxBytes` 64 MiB; keep 5 GiB floor and 0700/0600 | Met |
| `mayProfile` = directory usable + room only | Met |
| Watchdog: no gap/cap/cooldown branches; one episode; start-cost subtraction; idle check; rolling-hour 5% warning | Met |
| Worker `capture` message, `busy` with the current episode, freeze inside a capture noted not re-profiled | Met |
| POST 1–300 s, intervalUs 250–10000 default 1000; GET list; class-2 markers; no UI | Met |
| 0.5 s comments corrected | Met |
| Out of bounds (heap snapshots, trace_events, UI, profile location) | Respected |
| Acceptance tests (3 freezes 10 s apart, 600 × 1 MiB trim, < 5 GiB, busy, 2 s capture) | Met; all present and passing |
| Deviation: worker heap cap 512 MB | Judged on merits: harmless, see finding 3 |

## The specific checks asked for

- **Auth / tunnel (MEASURED by reading, no finding).** The global box-token gate runs at `index.mjs:4691` before the route at `index.mjs:4782`. Neither path is in the exempt list or the public-asset list, and `?token=` is honoured only on `/events` and `/pty`. So through the tunnel or the tailnet the routes answer only to a valid paired-device token, the same rule as every other `/api` route. No new exposure.
- **A 300 s request doesn't tie up the server (MEASURED).** The request handler waits on a promise, so the main thread stays free. The main thread pays two costs. Starting the profiler freezes it for 2.7–3.8 s (at a 1.9 GB heap; 3.1 s for the 60 s capture). Stopping it freezes it for at most 0.17–0.24 s, even for a 300 s capture at 250 µs. A second request in the meantime gets 409 immediately. On a restart, the drain waits at most 6 s, then cuts the request. The start freeze is the same cost the user already accepted for each profile. It goes into the hourly sum.
- **Worker memory (MEASURED).** A 300 s capture at 250 µs produced 0.86–0.88 M samples and an 8–9 MB file. It completed with the **old 128 MB cap** as well as with 512 MB. The process's peak memory rose by at most 9 MB during the stop. The box has 15.6 GB, 9.4 GB of it available right now, and the cap only limits the worker: it reserves nothing. So the raise is safe here. Prod profiles will be bigger, because the real server has many more functions, but they'd need to grow about 10× before 128 MB was even in question (INFERRED).
- **Disk safety (MEASURED by tests + reading).** Before sampling, the free-space floor (5 GiB) is checked on the profile folder's filesystem, which keeps the root disk (3.5 GB free) out. One file is capped at 64 MiB; a measured worst case is 9 MB. After each write, the trim keeps the newest files up to 512 MiB in total and removes stray temp files. Worst overshoot between the check and the write: one 64 MiB file on a volume with ≥ 5 GiB free. It holds.
- **No budget reintroduced (MEASURED by grep + tests).** There's none. `busy` comes from having one profiler session, not from a quota.

## Findings

1. **Blocking: after the worker dies, every capture request hangs forever instead of failing.** `blockProfiler.mjs:83` rejects only the captures that are pending when the worker exits. After that, `capture()` (`:96–100`) registers a new promise and posts to a dead worker, which silently drops the message. Nothing ever settles it. The route's own contract (`cpuProfileRoute.mjs:4`) promises a 500 when "its worker is gone". **MEASURED**: worker crashed by a thrown error, then `capture({seconds:1})` gave `"hung": "no answer after 8000 ms"`. Worker death is the exact failure the memory cap can cause: the request looks like a slow capture that never ends, and each try holds a socket open. This breaks the repo's "a press must do something" rule.
   **What would pass:** once the worker has exited or errored, `capture()` rejects at once with "the CPU profiler worker stopped" (the route then answers 500). Also, the main side gives each capture a deadline of `seconds` plus a margin (e.g. +60 s) and rejects if it passes, so a lost answer can never hang. Plus a test that kills the worker and then expects a capture to reject within a second. Take-the-fix-out: the new test must fail on 90cfb38c2.

2. **Minor: a capture longer than about 2 minutes through the public hostname will time out at Cloudflare, even though the capture succeeds.** Cloudflare's default proxy read deadline is 125 s (Cloudflare 524 doc, research-library entry 5 days old, one source, so treat it as unverified). The capture still runs and its file shows up in `GET …/cpu-profiles`, so nothing is lost; the caller just sees a 524. The doc's example already uses `127.0.0.1`. INFERRED. **What would pass:** one sentence in `release-box-runtime.md` saying long captures should run from the box (`127.0.0.1`) or the tailnet, and that a 524 doesn't mean the capture failed: list the files.

3. **Nit: the 512 MB worker cap isn't needed, and its comment is off.** The comment at `blockProfiler.mjs:62` says "~1.2M samples". Measured: about 0.87 M, an 8–9 MB file, with 128 MB enough (MEASURED). Keeping 512 is harmless. **What would pass:** either keep it with the measured figures in the comment, or revert to 128. Either is acceptable.

4. **Nit: a capture's file name looks like a freeze's.** Both are named `cpu-<time>-<ms>ms`, so a 3 s capture and a 3.0 s freeze look the same in the listing. INFERRED from `writeProfile` and the capture's `blockedMs: seconds*1000`. **What would pass:** optional. A distinct prefix (e.g. `cpu-capture-…`) accepted by the name pattern and the trim.

5. **Note, not a finding:** the route has no separate take-the-fix-out, and its wiring test checks the text order only. I checked the gate's position by reading it (above), so I don't need it.

## Did the build show my spec wrong anywhere?
Partly. The spec priced each profile at 1–2 s of main-thread time. On a 1.9 GB heap the test VM measured 2.7–3.8 s per start (prod: 1.1–2.4 s from 26 profiles). The spec's figure holds for prod today, but it grows with heap size. The hourly 5% warning is the right guard, and nothing in the build needs to change. Stopping a long capture is cheap (≤ 0.24 s), which the spec didn't know.

## Next
- @dev brief below (finding 1 required; 2 and 3 in the same pass).
- When it returns, send it to @tech-lead for owner review (round 2: only finding 1 is re-checked, plus anything new it touches).
- After merge and the lead's release, the live check (lead): for one hour, every `[cpu-profile] main thread frozen` line has a file or a disk reason, and none mentions cap or cooldown. `curl -X POST http://127.0.0.1:8787/api/diagnostics/cpu-profile -d '{"seconds":60}'` with the token returns a file on the big volume, and `GET /api/diagnostics/cpu-profiles` lists it. Any `[cpu-profile] starting the profiler cost …% of it` warning line is reported to the user.
