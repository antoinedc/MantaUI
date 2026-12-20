<!-- Output of `scripts/led-chats-parity.mjs`, run with the box's Node (/home/dev/manta/runtime/node/bin/node, v24.19.0) against the live box, read-only: tmux list-windows, opencode's database opened read-only, session reads through the box's own opencode client. Commit: see the branch's last commit touching this file. -->

Reading notes (not part of the script's output):
- The load average was ~7 while this ran, so it was not a quiet box, but opencode answered each read fast (3 s for all 186 here; 0.9 s in an earlier run), so the 44–73 s clicks of 20 Dec (p50 222–562 ms per read, p95 1.2–5.5 s, plus waiting for a pass already under way) are not reproduced by this script's HTTP number. What it shows is that the two sources agree and what the database costs.
- "Chosen chat" applies one rule to both sources' records (top-level, not internal, newest first, folder under a registered project path); it compares the sources, it does not re-test `classify`.
- The 200 ms budget is applied to the 186-id query on a started worker. The one-time cost of the process's first call (worker thread + opening the 14 GB database) is shown on its own line.

# Open-project-chat parity gate (DB path vs HTTP path)

- when: 2026-12-20T14:09:36.744Z; node v24.19.0
- chat windows with a session id: 186 (186 distinct sessions); by owner: user 97, view 2, job 87

## Records

- sessions found in both: 185; absent from both: 1
- unreadable over HTTP (unknown / error; not counted as a mismatch, counted as a failure of the gate): 0
- `time.updated` differed on the first read: 0; settled to equal on the re-read: 0
- **field mismatches: 0**

## Chosen chat per registered project (newest non-internal top-level chat in the project's folders; same rule on both sources)

| project | DB path | HTTP path | same |
|---|---|---|---|
| cantina-01a7ff7912 | ses_3164ee1f46324adc9fe36daaf4821580 (cantina:8) | ses_3164ee1f46324adc9fe36daaf4821580 (cantina:8) | yes |
| envie-e62e8dd2a3 | ses_c7fbcf2a1d014de686ff7ae43c78c3e8 (envie:2) | ses_c7fbcf2a1d014de686ff7ae43c78c3e8 (envie:2) | yes |
| leasebot-1386489c9a | ses_6891275f67e9465594eacd595ed34a61 (Leasebot:2) | ses_6891275f67e9465594eacd595ed34a61 (Leasebot:2) | yes |
| mantaui-4c3c95a591 | ses_ceff2f805b2a486ca0c43352a2b447a2 (azcat:4) | ses_ceff2f805b2a486ca0c43352a2b447a2 (azcat:4) | yes |
| misc-b74f18e13a | ses_d89293104ffeJeTRVTKb04361j (misc:2) | ses_d89293104ffeJeTRVTKb04361j (misc:2) | yes |
| plugin-builder-d874132f06 | ses_de6fd9675ffeNpUAeK33Pak1FK (plugin-builder:4) | ses_de6fd9675ffeNpUAeK33Pak1FK (plugin-builder:4) | yes |
| projects-7ef393f80d | ses_dc39d017fffeWVZGyXqQKmBHV4 (manta:1) | ses_dc39d017fffeWVZGyXqQKmBHV4 (manta:1) | yes |
| ronda-d1ab1bd8bd | ses_82cfb35b1df44d5d8f13353766d18cf7 (ronda:1) | ses_82cfb35b1df44d5d8f13353766d18cf7 (ronda:1) | yes |

- projects with a chat: 8; **different choices: 0**

## Timing

- DB, one query for 186 ids: **20 ms** (budget 200 ms); the same query again: 9 ms
- DB, one-time cost of the process's first call (starting the worker thread and opening the database; a one-id call): 131 ms
- HTTP, 186 reads, 4 at a time: 2876 ms

## Result: PASS
