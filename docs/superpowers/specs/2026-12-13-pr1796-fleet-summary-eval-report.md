# Fleet project summaries — main vs this branch, scenario by scenario (PR #1796 fix round, 2026-12-13)

Candidate = this branch after merging main `722a9819` (Fleet summary writer version 4). Main = `722a9819` (writer version 3). Baseline for the kit is current main, read from git
(`scripts/fleet-summary-eval/baseline.mjs`, `BASELINE_REF = 722a9819`), not the frozen November prompt.

## 1. What can be said without a model (generated; `node scripts/fleet-summary-eval/promptReport.mjs`)

Deterministic comparison of the two prompts, every scenario (no model is called). Main = `722a9819` (writer version 3); candidate = this branch.

| Scenario | Main hands the writer | Candidate hands the writer | Checks on the candidate's prompt |
|---|---|---|---|
| S1 A result just ended and a new task started | 2753 chars: 1 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5397 chars: 1 running, 3 timeline events (3 new), 0 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S2 The owner started a new chat while older work had ended | 2770 chars: 1 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5440 chars: 1 running, 3 timeline events (3 new), 1 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S3 The owner redirected a running task with a message | 2654 chars: 1 running, 0 ended (7 days); no timeline, rhythm, excerpt or seen | 5210 chars: 1 running, 2 timeline events (2 new), 1 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S4 A project worked on around the clock: yesterday's result is old news | 2822 chars: 3 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5587 chars: 3 running, 4 timeline events (4 new), 0 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S5 A project touched twice a week: last week's result is still current | 2682 chars: 0 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5059 chars: 0 running, 2 timeline events (2 new), 0 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S6 A routine started minutes ago; the other work is days old | 2832 chars: 0 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5341 chars: 0 running, 3 timeline events (3 new), 0 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S7 Nothing for nine days; a weekly routine is next | 2751 chars: 0 running, 0 ended (7 days); no timeline, rhythm, excerpt or seen | 5056 chars: 0 running, 1 timeline events (1 new), 0 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S8 A decision is waiting while two tasks run | 2760 chars: 2 running, 0 ended (7 days); no timeline, rhythm, excerpt or seen | 5363 chars: 2 running, 2 timeline events (2 new), 0 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S9 Ronda replay: the summary the owner saw is out of date | 2969 chars: 0 running, 2 ended (7 days); no timeline, rhythm, excerpt or seen | 5689 chars: 0 running, 5 timeline events (3 new), 0 owner excerpt(s), 0 paused; owner last seen, with the input snapshot | all 9 hold |
| S10 A handoff Manta requested against a task with no recorded origin | 2661 chars: 2 running, 0 ended (7 days); no timeline, rhythm, excerpt or seen | 5216 chars: 2 running, 2 timeline events (2 new), 0 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S11 A task didn't finish and was restarted | 2736 chars: 1 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5251 chars: 1 running, 3 timeline events (3 new), 0 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S12 The owner saw the current text 20 minutes ago and nothing is new | 2719 chars: 1 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5198 chars: 1 running, 3 timeline events (0 new), 0 owner excerpt(s), 0 paused; owner last seen, with the input snapshot | all 9 hold |
| S13 The owner wrote a follow-up after the work had finished | 2710 chars: 1 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5310 chars: 1 running, 3 timeline events (3 new), 1 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S14 One task paused by the owner, another done, nothing running | 2837 chars: 0 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5434 chars: 0 running, 3 timeline events (3 new), 0 owner excerpt(s), 1 paused; owner never seen a summary | all 9 hold |
| S15 The owner started two chats minutes apart | 2678 chars: 2 running, 0 ended (7 days); no timeline, rhythm, excerpt or seen | 5341 chars: 2 running, 2 timeline events (2 new), 2 owner excerpt(s), 0 paused; owner never seen a summary | all 9 hold |
| S16 The owner has not looked for three days | 2719 chars: 1 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5308 chars: 1 running, 3 timeline events (3 new), 0 owner excerpt(s), 0 paused; owner last seen, with the input snapshot | all 9 hold |
| S17 The owner saw the text five minutes ago; one thing is new | 2719 chars: 1 running, 1 ended (7 days); no timeline, rhythm, excerpt or seen | 5229 chars: 1 running, 3 timeline events (1 new), 0 owner excerpt(s), 0 paused; owner last seen, with the input snapshot | all 9 hold |

All 17 scenarios × 9 checks hold.

How to read it: the right-hand column runs nine checks on the candidate's prompt (`candidateChecks`): newest event first; an owner message of the current stretch is on the
timeline; owner excerpts are carried; every decision is kept and still listed as waiting on the owner; every routine and scheduled task is kept; no "in the project: yes" beyond
the tasks the scenario says landed (no merge is invented); nothing of the summary the owner saw (title, short text, bullets) is in the prompt; and what is new since the owner last
saw a summary is tagged exactly as the scenario says; and "you started a new chat" appears only for a chat start the scenario recorded (every other owner message reads as a message into an existing chat). These are properties of the INPUT the writer is given. They do not say what the writer answers.

## 2. Model-judged results (writer answers graded by the judge): **N/A — not run**

The 17 scenarios × 5 runs, the judge calibration and the per-check pass counts of `report.mjs` need about 525 model calls per prompt (a cheap writer and a stronger judge, one
call at a time, 45–75 minutes per prompt). The owner review says "No paid eval without authority"; that authority was asked for and had not been given when this report was
written, so **no model was called and every model-judged cell is N/A** (no pass/fail is claimed for the writer's output on any scenario, for main or for the candidate).
**Prepared, not run.** Run it yourself, on the box, as the box user, from a FULL clone (the baseline is read from git, so `722a9819` must be there). Two runs, one after the other, never together:

```sh
git fetch origin && git cat-file -t 722a9819            # must print "commit"
git worktree add ../eval-1796 <FINAL HEAD SHA> && cd ../eval-1796 && npm ci
export PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_UPDATE=1 PROMPTFOO_DISABLE_SHARING=1
# optional, to pin the models instead of the defaults (writer = the box's Summary model; judge = the strongest OTHER connected model):
#   export SUMMARY_EVAL_WRITER=<provider>/<model> SUMMARY_EVAL_JUDGE=<provider>/<stronger model>   # the judge can never be the writer

# 1. MAIN (722a9819's prompt, read from git: BASELINE_REF in scripts/fleet-summary-eval/baseline.mjs), same scenarios, same models
SUMMARY_EVAL_PROMPT=main npx -y promptfoo@0.126.0 eval -c scripts/fleet-summary-eval/promptfooconfig.yaml --repeat 5 --no-cache
node scripts/fleet-summary-eval/report.mjs scripts/fleet-summary-eval/out/results.json --expect-baseline
cp scripts/fleet-summary-eval/out/results.json scripts/fleet-summary-eval/out/baseline.json

# 2. THE CANDIDATE (this branch's prompt)
npx -y promptfoo@0.126.0 eval -c scripts/fleet-summary-eval/promptfooconfig.yaml --repeat 5 --no-cache
node scripts/fleet-summary-eval/report.mjs scripts/fleet-summary-eval/out/results.json
cp scripts/fleet-summary-eval/out/results.json scripts/fleet-summary-eval/out/candidate.json

# 3. SIDE BY SIDE
node scripts/fleet-summary-eval/report.mjs scripts/fleet-summary-eval/out/candidate.json --compare scripts/fleet-summary-eval/out/baseline.json
```

- **Time and cost:** each run is about 525 model calls (85 writer calls, 200 judge calls for the scenarios, 240 for the three calibration passes), one at a time with a 1.5 s pause: **45–75 minutes per run, about 2–2.5 hours for both**, roughly **$5 per run, about $10 in all** at list prices with an opus-class judge (on a subscription seat it counts against the plan). Estimates, not measured on a healthy box. Don't run it while the box is busy.
- **Where results land:** `scripts/fleet-summary-eval/out/` of that checkout (git-ignored): `results.json` (overwritten by every run, hence the copies), `baseline.json`, `candidate.json`, and main's prompt module `baseline-722a9819.mjs`. Nothing is written to the box's state, no durable session is created, and only invented scenario data leaves the box.
- **Exit codes of `report.mjs`:** 0 passed (with `--expect-baseline`: main's prompt failed at least 3 of S1–S4 and the judge was reliable), 1 failed or **JUDGE UNRELIABLE**, 3 **INCOMPLETE** (a call errored: errored runs are never wrong answers; run again once the box is healthy), 2 unreadable input.
- **How to read the candidate report:** (1) calibration first: the judge must grade all 34 hand-written samples correctly in all three passes, otherwise nothing counts; (2) code checks 100%; (3) each scenario's "must lead" checks at least 4 of 5 runs, each "must not claim" check 5 of 5; (4) at least 90% of judge checks overall. That is the bar for a pass.
- **How to read `--compare`:** one row per scenario with main's cell and the candidate's cell (PASS / FAIL / N/A where a side has no completed runs), and what moved. Read, in this order: any scenario that went PASS → FAIL (a regression: explain each); main's S1–S4 results (the baseline is expected to fail at least 3 of them — if main passes most of them, reassess the gain rather than weakening main); S2, S3, S13 (a recorded chat start, a redirect of working work, a follow-up after the work ended: the owner's newest message must lead without the writer inventing a chat); S8 (a real pending decision must still lead). Everything else is context.
- **Live check after release (not part of this run):** in an older chat (more than 90 days idle) redirect work that is running; the next summary should lead with the new priority, say the owner wrote to that chat rather than started a new one, and a real pending decision still comes first.

Until it is run, the only claim here is the one in §1: the candidate's prompt keeps what must not be lost and carries nothing it must not.

## 3. The independently captured case: **N/A**

No case captured from real data is included. The box's own records name real projects, chats and messages, and this repository is public, so such a case cannot be committed; and
grading what a writer says about it is the paid part (§2). The nearest case is S9, a replay of the Ronda incident described in the spec, written by the PR's original author — it
is in §1 (all nine checks hold) and is not independent of the scenario set.

**The missing input**, named so it can be supplied: one real project's last 14 days as the box holds them (the prompt-origin rows with their `busy` / `fresh` marks, the task and routine records, the session titles), sanitized by the owner (names, titles and message texts replaced), plus the owner's own statement of what the lead of that project's summary should have been at that moment. Nobody but the box's owner can produce either; with them it becomes an 18th scenario whose facts and checks the PR's author did not write.

What IS covered without a model, from the real store to the prompt (`src/server/projectActivity.storeToPrompt.test.mjs`): a chat resumed after 91 days, a chat that predates recording, a genuine first message, and automation-sent messages each reach the writer as the right line ("you wrote to … while it was working" / "after it had finished", "you started a new chat" only with the recorded evidence, a scheduled run or only a time).

## 4. What changed against main, and why

| Change | Why |
|---|---|
| The writer is given a timeline (tasks, routine runs, the owner's own messages, scheduled prompts) with "this stretch / earlier" and "after it: N", the project's rhythm, paused work, and ≤ 6 screened owner excerpts, with the lead rules in the prompt | Main gives lists; "what is current" could not be told from "what is old" in a project worked on around the clock or one touched twice a week |
| What the owner saw is metadata only: when, and the input snapshot of that summary; events after the snapshot are tagged new; no text of any summary is ever given, in any state | Owner review finding 1 / #1809: prior prose can revive a resolved request. The cutoff is the pass-start snapshot, not the end of the model call, so a message sent while a summary was being written still counts as new |
| `WRITER_VERSION` 3 → 4 | The rules and inputs changed meaning; every stored text is rewritten at once and hidden until then |
| Who started something is only what the box recorded: `manta-handoff`, `agent-chat`, `routine`, or nothing; the owner's part is only messages recorded with the `user` origin; the retired CTO role is not read | Finding 2: "unknown is not human" |
| Task events are placed on projects by `projectSlugOfJob` (the Architect's tasks are never events), all at once; sessions and routine runs by one read-only lookup per distinct folder, all at once | Finding 2: main's exclusion and batched reads are kept |
| `prompt_origin` keeps `source_ref` and gains `busy` and `fresh`, each added in place and guarded | Main's origin recording is preserved; the summary needs "was the session running when the owner wrote" and, as the only evidence a message began a chat, `fresh` (set when manta-server created the chat and nothing had been sent into it; any other prompt, command or restart uses it up) |
| "You started a new chat" needs that record; every other owner message is "you wrote to <chat>" with whether work was running | Round two finding 1: rows are pruned after 90 days and chats predate recording, so the oldest row we hold is not evidence a chat began there — a resumed old chat read as brand new and hid that the owner redirected ongoing work |
| Fleet page: the desktop reports, in the background, which summaries were on screen (2 s, visible, focused window; batched; stops for the page session if the call throws) | No control or step is added; main's trimmed Fleet and its refresh icon are untouched |
| Evaluation kit: baseline = current main from git; scenarios use recorded origins (S1 and S11 no longer say the owner handed off / restarted a task: the box records neither); `report.mjs --compare`; `promptReport.mjs` | Finding 3: no frozen prompt copy in the tree; the comparison is against what main ships now |
