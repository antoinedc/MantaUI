# Owner review: very large requests skip the diagnostics parse

```
VERDICT: SIGN OFF
COMMIT: 5ccb11f7 (branch large-requests-skip-the-diagnost-80a1aa68), merges cleanly with main 08dcf225
CORPUS: 3,000 generated ordinary requests, main against the branch, on Node and Bun: identical lines
UNVERIFIED: the effect on a live box; the date of the 7-day cache check
CHANGES: none
NEXT: lead merges, then the live check below
```

## Checked
| Point | Result |
|---|---|
| Outgoing request | The code that builds and sends requests is not in the diff; the recorder only receives immutable text. The 10 MB byte comparison passes |
| Ordinary requests | 3,000 mixed requests (both providers, pruned history, continuations, compactions, broken bodies, late and missing results): every line identical to main apart from the per-recorder counter |
| Content in the log | A marker in every body field of a 12 MB request: absent from the line. `bytes` is the real byte size |
| Memory | 8 large requests queued, then 78 recorded and waiting for a response: 0 MB held, Node and Bun |
| Cost at 30 MB, median of 7 | Node 199 to 4.7 ms; Bun 51 to 1.3 ms. Dev's gain confirmed in direction and final cost (another machine) |
| Tests | 278 of 278 related tests pass. Removing the limit fails 4 tests; keeping the old snapshot fails 1 |
| Existing boxes | The normal update copies the add-on when its files differ and restarts OpenCode. No manual step (read, not run) |

Dev's deviations (time, provider, two process markers) are accepted: the log reader needs the time, and the markers separate a restart from a first request.

## Decision: the pause-cache report
**Acceptable; no change.** `pauseCacheReport.mjs` treats an oversized line as a 5-minute write.
- **Still right:** pause rewrites per 1,000 requests, the report's main result. It uses only times and token counts.
- **Too low:** cost per request, only for oversized requests really on 1 hour. With the baseline averages (about 7.8k written, 134k read per request): -0.3% if they are 1% of requests, -1.5% at 6%, -4.8% at 20%. The expected saving being checked is 8.5%. 6% is all 991 requests of the 14 photo conversations against a 16,000-request day, so it is a high case.
- **Can be missed:** "rewrote although the previous request was 1 hour", when that previous request was oversized. A switch to 1 hour made on an oversized request is also missed, or counted late.
- **Who relies on it:** one decision, the 7-day check of the 1-hour cache for background work (#144, merged 22 Dec, so due about now). Its rule is to revert if cost rose. Run it on lines written before this change reaches the box. If it runs later and the log has `too-large` lines, read the cost as a lower bound and don't conclude from a narrow pass.
- **Alternatives rejected:** leaving the lines out moves the gaps between requests and so breaks the main result; recording the lifetime means scanning the large body again or a new field through the sending code. Neither is worth it for one check.

## Notes, no action
- No test fails if the recorder keeps the large bodies in its queue. Measured here instead.
- The first small request after an oversized one is labelled "first request seen" in the loss report. This mainly happens after a compaction.

## Live check after the update
In `~/.manta/request-fingerprints.jsonl`: ordinary lines look as before; the next job reading scanned pages gives `too-large` lines with `bytes` and `out`, and no `fingerprint_error`. A similar photo run will still slow the box: this removes at most about a sixth of the added load (spec).
