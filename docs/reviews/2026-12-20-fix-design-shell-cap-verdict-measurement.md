# Fix design: how the shell-output cap trial gets its verdict (2026-12-20)
Reviewed: origin/main 796e0a099 (trial shipped in 3dd07a1b, #1940); spec §6 of `docs/superpowers/specs/2026-12-16-token-savings-wave1.md`
(AC6.4); `scripts/audit/tokens/shellCapArms.mjs`, `runtime-report.mjs` §6b, `docs/opencode-plugins-v2/manta/lib/shellCap.ts`; the verdict
routine (2a563660) and its memory; a read-only scan of the live store over 2026-12-17 08:42 → 2026-12-20 09:54 UTC.
Choice: **keep the trial running; add a direct, per-capped-result measurement before the 12-24 verdict, and judge on it instead of
whole-job cost alone.** Why: the AC6.4 rule as written compares numbers whose noise is several times bigger than anything the cap can move.

## Problem and root cause
Item #148 is the routine's "7-day verdict". Run #5 (today) correctly said "not due". The tech question is whether the verdict it will give on
12-24 can be trusted. It can't, as specified:

1. **The headline is mostly job mix, not the cap** (CONFIRMED, interim data). 3 days, 583 "on" / 665 "off" jobs since go-live:
   | per job | on | off | on vs off | 95% CI (bootstrap, job level) |
   |---|---|---|---|---|
   | $ | 1.56 | 1.78 | −12.5% | −25% … +3% |
   | model calls | 39.0 | 36.7 | +6.2% | −5% … +19% |
   | rounds per tracker item | 1.72 | 1.66 | +3.4% | −6% … +15% |
   The only thing the cap changes is the size of long shell results. Their whole carry cost (runtime-report §6b) is $0.19/job (on) vs
   $0.22/job (off): a $0.026 gap, ~1.5% of job cost (≈7% if the spend report's 5x-higher carry estimate is right). The observed $0.22/job
   gap is ~10x what the mechanism can produce; split by model it flips sign (Opus −14.5%, Sonnet +9.2%). At 7 days the CI half-width
   shrinks only to roughly ±9 points (×√(3/7)), still wider than the true effect (1–7%).
2. **"Rounds per item must not rise" is a coin toss** (CONFIRMED by construction): with no effect at all, a point estimate rises half the
   time. Same for "calls rise < 5%" with a ±12-point CI.
3. **The routine's sample count is wrong** (CONFIRMED): it counts jobs in the job store, which keeps only the latest ~220 records ("55 jobs,
   sample small"). The session store holds ~1,250 trial jobs in 3 days.
4. **Go-live is ~2 h later than the routine assumes** (CONFIRMED): 30 "on" shell results over 20k went through uncut, all between
   12:21 and 14:33 box time on 12-17; none since. The cap took effect with the 14:35 restart, not the 12:17 one. Small dilution, but the
   window should start 2026-12-17 14:35 and the verdict run be on/after 12-24 14:35.

What is working (checked): arms split evenly (583/665, consistent with 50/50); the cap fires (~420 extra results in the 16–20k band on the
"on" arm vs 552 uncut >20k results on "off"); average shell result size −11% on "on"; no `shell_cap_error` in the OpenCode log; this very
review's own shell output was cut once with a correct note and path.

## Options
| Option | Right on the question asked | Cost / limits | Fit | Build / run | Verdict |
|---|---|---|---|---|---|
| A. Run AC6.4 as written on 12-24 | No: noise decides keep/stop (above) | none | as specified | 0 | Reject |
| B. Run longer (4–6 weeks) on the same whole-job metrics | Only if the effect is ≥ ~5%; at 1.5% never | weeks of a known-small saving or loss | same report | 0 | Reject as the main answer |
| C. Measure the cap where it acts: per long shell result, saved carry (exact, from sizes and later requests) and harm signals (re-run of the same command, read of the full file, failures hidden), "on" vs "off"; whole-job numbers reported with CIs as guardrails | Yes: thousands of events, low noise, measures both sides of the trade | read-only script on the store | extends runtime-report / shellCapArms | S | **Choose** |

## Choice and why
C. The saving is mechanical and can be computed exactly per cut result; the risk (the agent re-runs a long command or misses a failure) is a
per-event behaviour with ~500 events per arm per 3 days, and the "off" arm gives its natural rate. Whole-job cost, calls and rounds stay in
the report as guardrails with confidence intervals, so a real harm still shows. A trades a decision for a coin flip; B waits weeks for a
signal smaller than its noise.

## Build brief for @dev
- Build: a read-only report `scripts/audit/tokens/shellCapEvents.mjs` (pure core + test, same pattern as `codemodeTrialCore.mjs`), and a
  "with 95% CI" column in `renderShellCapArms` (job-level bootstrap for $/job and calls/job; item-level for rounds/item). It reads the
  OpenCode store read-only in time windows, exactly like `runtime-scan.mjs` (never inside manta-server). Window starts 2026-12-17 14:35
  box time; trial sessions only (arm from the session stamp, as `shellCapArms.mjs`).
- For every shell result in a trial session whose uncut size is over 20,000 characters (on: the cap's note gives it; off: its own size):
  1. **Saved carry ($)**: on — (size OpenCode alone would have passed − size passed) × the session's later requests until the next compaction,
     priced with runtime-report's carry function. OpenCode alone passes min(full size, its own cut); take its cut size from the plugin
     (`shellCap.ts`), don't re-derive it. Off — the same figure as "would have saved". Report total and per day per arm.
  2. **Re-run**: the same command (normalised whitespace) run again in the same session within its next 10 shell calls. Rate per arm.
  3. **Full file read**: a later read/shell call in the session naming the note's path (on only).
  4. **Hidden failure**: on results whose cut middle had failure lines (the note says so), and the next 5 tool calls: count those that read
     the file, re-ran, or acted on a kept failure line; list up to 10 session ids for a human to sample (the routine's "sample 5").
- Print: per arm counts, saved carry, re-run rate with a 95% CI (two-proportion), full-file reads, the failure list; then the guardrail
  table with CIs.
- Step 1: none.
- Out of bounds: the cap itself, the plugin, the arm draw, the job store, the routine (the lead updates its prompt, see decisions). No
  change to what users see.
- Settled: no new production logging mid-trial (a plugin change would need a release and restart and split the window). Counterfactual
  size from the note + OpenCode's known cut is precise enough.
- Acceptance: unit tests on the core with a synthetic store (`withFixtureDb()`), including one cut result with a failure in the middle, one
  re-run, one file read, one off-arm >20k result, one compaction that ends the carry. Run it once on the live store (read-only) and commit
  the output beside this note. Targeted tests only; any full check on a Freestyle VM.
- Size: S.

## Decisions for the user (recommendation first)
1. **Replace AC6.4's keep rule with** (recommended): keep the cap (and extend it to all jobs) if the saved carry is positive **and** the
   "on" re-run rate is not significantly above "off" (CI of the difference not wholly above 0) **and** no whole-job guardrail is significantly
   worse (its CI wholly above 0). Switch off if any guardrail or the re-run rate is significantly worse. Otherwise keep — it is a one-line,
   two-way door. Alternative: keep AC6.4 as written, accepting that the result is mostly chance.
2. The verdict routine's prompt needs three edits (lead, not @dev): window starts 12-17 14:35; count jobs from the report, not the job
   store; run the new events report as the primary evidence.

## Unverified
- Which carry estimator is right (box §6 vs spend report, 5x apart) is still open (spec Q5); the saving range above spans both.
- Where the plugin's `console.log` lands in production: no `shell_cap_error` was found in `~/.local/share/opencode/log/opencode.log`,
  which may not be where it writes.
- The 14:35 effective start is inferred from the last uncut "on" result (13:33 UTC) and the Code Mode trial's restart time, not from a
  restart log.
