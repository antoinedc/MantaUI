# Settle lag: how long finished background jobs kept their slot (baseline before D1)

Generated 14 Dec 2026 with `node scripts/settle-lag-report.mjs --log <copy of ~/.manta/delegate-liveness.jsonl> --tz Europe/Paris`
over a copy of the box's log (3,126 lines, 14 Nov to 14 Dec 15:18 CET). Lag = terminal write minus the job's last progress, `done` jobs only.
Spec: `docs/reviews/2026-12-14-slots-queue-needs-you-topics.md` §D, Brief D1.

This is the **before** picture: no line carries `settledBy` yet. After deploy, run the same command on the live log (`--since <deploy epoch ms>`);
the `settled by` column then shows how many jobs the event, a re-check and the sweep released.

The independent case from the brief, `job_a0955624-f00a-483a-83eb-70d432eb0cf6` (a dev build), is in the 14 Dec row: 19.4 min late.

```
day         jobs  p50 min  p90 min  max min  >10 min  >30 min  settled by
2026-11-14    31      0.1      0.4      0.5        0        0  -
2026-11-15    23      0.0      0.1      0.1        0        0  -
2026-11-16     2      0.0      0.0      0.0        0        0  -
2026-11-17    14      0.0      0.2      0.3        0        0  -
2026-11-18    24      0.0      0.0      0.1        0        0  -
2026-11-19    24      0.0      0.1      0.2        0        0  -
2026-11-20    16      0.0      0.0      0.1        0        0  -
2026-11-21    22      0.0      0.2      0.4        0        0  -
2026-11-22    22      0.0      0.1      0.3        0        0  -
2026-11-23    55      0.1      0.3      0.6        0        0  -
2026-11-24    59      0.1      0.2      0.7        0        0  -
2026-11-25    43      0.0      0.1      0.4        0        0  -
2026-11-26    37      0.0      0.1      0.2        0        0  -
2026-11-27    26      0.0      0.1      0.2        0        0  -
2026-11-28    91      0.1      0.6      2.5        0        0  -
2026-11-29   125      0.1      1.1      2.7        0        0  -
2026-11-30   107      0.2      1.6      7.0        0        0  -
2026-12-01   117      0.3      1.3      5.0        0        0  -
2026-12-02    66      0.2      0.9      1.7        0        0  -
2026-12-03    98      0.1      1.2      3.4        0        0  -
2026-12-04    71      0.0      0.1      0.1        0        0  -
2026-12-05   118      0.0      0.8     13.3        1        0  -
2026-12-06    96      0.0      0.3      2.6        0        0  -
2026-12-07   125      0.1      1.5      6.7        0        0  -
2026-12-08   149      0.1      0.5      4.2        0        0  -
2026-12-09   220      0.1      0.9      8.8        0        0  -
2026-12-10   229      0.3      4.3     17.5        5        0  -
2026-12-11   212      0.5      4.7     36.9       11        3  -
2026-12-12   235      0.6      5.4     21.3       13        0  -
2026-12-13   313      0.7      3.8     47.0       16        3  -
2026-12-14   177      1.3      5.7     53.0       13        5  -
```
