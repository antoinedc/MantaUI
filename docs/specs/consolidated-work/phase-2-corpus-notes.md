# Phase 2 corpus gate, round 2 — what the three reports show (2026-12-11, this box)

Round 2 of the owner review (`phase-2-owner-review.md`): who typed a message, windows in order, Done at migration, day-one active counts. The round-1 reports
(commit 9e392448) are replaced by these; their figures are quoted below as "before".

Commands (outputs committed beside this file; `--read-ms 60000` because the box was at load ~11 and the 10 s read budget the server itself uses made the
3,400-message Cantina chat fail on some runs):

1. `node scripts/topic-migration-report.mjs --no-model --read-ms 60000` → `phase-2-corpus-report-1-no-model.txt`
2. `node scripts/topic-migration-report.mjs --model summary --cache /mnt/HC_Volume_105783934/dev-cache/opencode-tmp/topic-cache-phase2 --read-ms 60000` → `…-2-model.txt` (the box's Summary model: anthropic/claude-haiku-4-5)
3. `node scripts/topic-migration-report.mjs --cache <the same folder> --read-ms 60000 --apply-undo` → `…-3-cache-apply-undo.txt`

**The answer cache is kept** at `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp/topic-cache-phase2/` (31 small JSON files, keyed by the content hash of each conversation).
Run 3 with it makes 0 calls and gives the same plan hash as run 2 (`e434a45db2dacf6d`); the same command redoes the whole corpus without a model call. The cache is
only valid for this planner and prompt: a rule or prompt change changes the hashes, so it is simply not hit.

| | run 1 | run 2 | run 3 |
|---|---|---|---|
| model calls made / estimated tokens in / out | 0 | **49** / 167,818 / 27,300 (cap 80 / 500k / 100k; before: 51 / 174,845 / 30,362) | **0** |
| units, topics, failures, fallbacks | 1,228 · 240 · 0 · 31 (no writer) | 1,228 · 303 · 0 · 0 | 1,228 · 303 · 0 · 0 |
| duration | 69 s | 456 s (windows of one conversation now run one after the other; before 334 s) | 39 s |
| apply → undo on the scratch store | — | — | 1,235 units applied, 0 failed; topic 303, topic_message 4,490, topic_source 12, topic_outcome 252, project_thread 7; **after undo every count is back to 0** |

## Before / after, per project (run 2, the model run; "before" = report 2 at 9e392448)

| Project | Topics | Active on day one (waiting + in progress + open) | Done on day one |
|---|---|---|---|
| cantina | 65 → **47** | 4 → **5** (waiting 4, open 1) | 61 → 42 |
| envie | 86 → **72** | 36 → **17** (waiting 4, open 13) | 50 → 55 |
| leasebot | 41 → **33** | 4 → **2** (open 2) | 37 → 31 |
| mantaui | 46 → **38** | 25 → **19** (waiting 2, in progress 1, open 16) | 21 → 19 |
| ronda (d1ab1bd8bd) | 36 → **26** | 15 → **8** (waiting 1, open 7) | 21 → 18 |
| projects | 101 → **82** | 0 → 0 | 101 → 82 |
| misc / plugin-builder | 3 → 3 / 2 → 2 | 0 / 0 | all done |
| **all** | **380 → 303** | **84 → 51** | 296 → 252 |

Run 1 (no model, deterministic fallback; every project's day-one active count is higher because nothing is closed by the model): cantina 2, envie 58, leasebot 6, mantaui 28, ronda 13.

Background messages kept out (box-wide): **4,865 → 5,249** (before: 1,723 prefix, 3,120 repeated, 22 scheduled; now: 2,864 `origin:unknown`, 208 `no origin record`, 273 prefix, 1,904 repeated). The
recorded-`unknown` and unrecorded messages are what moved; most of what the old rules called "repeated" or "prefix" is now named by its recorded origin first. Messages typed by a person, in topics: 4,842 → 4,513.

## Against the round-2 brief's expected direction

- **Envie and Cantina fall**: 86 → 72 and 65 → 47. Envie's day-one active count falls from 36 to 17. Not a target; what stays is read from the conversations: the 17 active Envie topics are the founder's
  own subjects of the last three days (menu scraping, geocoding, iOS list bugs, logo, share-sheet animation …), most with agent runs attached. None of the topics left is made of "Retry this chat's refused @dev handoffs",
  "Read-only live check" or tracker label notices (the only match for those words in the whole report is a topic title that quotes one).
- **Cantina keeps 47 topics, and its active count rose by one (4 → 5)**: the chat has 3,311 messages typed by a person, now 3,026 after the program messages left; the model sees only the newest 360 (six windows), the other 2,736 are the single "Earlier in …"
  topic (unchanged cap). The 46 topics in the last 360 messages come from six windows read in order. Four of the five active ones are *waiting*: the last agent run attached to each ended failed, blocked or stopped (the report has no live questions, so that is the only way to wait). One is open.
  Where a later window did not recognise an earlier topic it opened a second one with the same words (e.g. "OpenCode restart coordination and job preservation" twice); the pass merges by the model's `continues`, not by title, as the brief says.
- **The apartments.com chat (Leasebot) is not "a handful"**: 13 topics for about 100 messages typed by a person over weeks (plugin build, replies tracking, batch submissions, IP switching and rate limits, four rounds of filter work, landlord hunt). The model follows the prompt line "roughly one per ten messages"
  and the subjects really are different pieces of work; no rule was added for it. Its day-one active count is 0 (all quiet 3+ days).
- **Active on day one is mostly ≤ ~15**: cantina 5, leasebot 2, ronda 8, and zero in the small projects. **Two are above: envie 17 and mantaui 19**, both busy within the last three days (Envie's are described above; mantaui's are this project's own current work: the tracker, the agent/conversation UX, token optimisation, research tools). Nothing was tuned to get under 15.
- **Unattached work stays 13**: tracker-started jobs with no message of a person behind them (the decision in the owner review: they stay unattached).

## What changed in the rules (all tested)

1. **Who typed it** (`background.mjs`, `originVerdict`, exported for 3a / 3c): a message is a person's when it has a `user` origin record, or a command record (a slash command the person ran), or it is older than the origin store's first record and no text rule flags it. Any other recorded origin (`unknown` included) and any unrecorded message from after the record began is background (`origin:<x>` / `no origin record`). The start of the record is the oldest origin row (`promptOrigins.userSessions().since`, read once per run; the run fails if it can't be read).
2. **Windows in order** (`modelPass.mjs`): a conversation's windows are asked one after the other; every later prompt lists the topics so far as `T<n>: title — where it stood` (the 40 most recently touched, numbers never change) and an answer entry is either a new `title` or `continues: "T<n>"`. An unknown `T` is an invalid answer (one retry). Merged by `continues`. The per-unit cost pre-check reserves room for the list.
3. **Done at migration** (`unitPlan.mjs`): a model topic with a conclusion, or a launch-only topic whose work all ended well, starts as Done (`done_kind: done`, outcome = the conclusion; for a launch topic the first paragraph of the answer to its message) when nothing runs, nothing waits on the person and the last work did not fail. 252 of 303 topics are done.
4. `src/server/topics/AGENTS.md` (empty) deleted. The report has "Active on day one: N (waiting W, in progress I, open O)" per project.

A new message reopens a Done topic through the existing rule of the status function (a newer message than `doneAt` is not done); nothing in this round changes that. A message that continues a topic in a later window clears the earlier conclusion (the latest window's word wins), tested.

## Read budget

`--read-ms 60000` for the committed runs, as before; the server keeps 10 s plus one retry. The three runs had no read failures.
