# Phase 2 corpus gate — what the three reports show (2026-12-11, this box)

Commands (outputs committed beside this file; `--read-ms 60000` because the box was at load ~16 and the 10 s read budget the server itself uses made the
3,400-message Cantina chat fail on two of five runs, see "Read budget"):

1. `node scripts/topic-migration-report.mjs --no-model --read-ms 60000` → `phase-2-corpus-report-1-no-model.txt`
2. `node scripts/topic-migration-report.mjs --model summary --cache <empty dir> --read-ms 60000` → `…-2-model.txt` (the box's Summary model: anthropic/claude-haiku-4-5)
3. `node scripts/topic-migration-report.mjs --cache <the same dir> --read-ms 60000 --apply-undo` → `…-3-cache-apply-undo.txt`

| | run 1 | run 2 | run 3 |
|---|---|---|---|
| model calls made / estimated tokens in / out | 0 | **51** / 174,845 / 30,362 (cap 80 / 500k / 100k) | **0** |
| units, topics, failures, fallbacks | 1,216 · 241 · 0 · 32 (no writer) | 1,216 · 380 · 0 · 0 | 1,216 · 380 · 0 · 0 |
| apply → undo on the scratch store | — | — | 1,223 units applied, 0 failed; topic 380, topic_message 4,820, topic_source 11, topic_outcome 296, project_thread 7; **after undo every count is back to 0** (`countsRestored: true`) |

Run 3 against run 2: same 380 topics, same 4,842 messages in topics, same background count; the model made **0 calls**. The reports are not byte-identical
only because the box kept moving between the runs (a job's record changed kind 63→62 / 692→693, one more agent run was added to an open topic, the out-of-scope
count went 18,813 → 18,814). Same inputs give the same ids and plan (tested in `migration.test.mjs`, "two runs over unchanged inputs…").

## Against the brief's expected shapes

- **Whole box.** Every in-scope unit has exactly one disposition (1,216 units; 700 attached, 419 stay with a routine, 43 sorted, 34 left as they are, 5 nothing, 15
  unattached). Out-of-scope sessions are only counted (18,813). 51 calls ≤ 80, 174,845 input tokens ≤ 500k. No failure in runs 1–3.
- **Leasebot.** 70 routine runs stay with their routine; the apartments.com chat's scheduled / program messages are counted as background (686+ in the chat; 4,865
  box-wide: 1,723 by prefix, 3,120 repeated text, 22 scheduled), project chat = the chat with the most recent message **typed by a person** (the Stripe chat; the
  scheduled chat did not win). **Difference:** the apartments.com campaign chat yields about 18 topics, not "at most 3". It has about 110 typed messages next to ~1,100 background ones (weeks of work in one conversation: plugin build, daily batches, IP switching, filters, city expansion). The model split it by what the typed messages are about;
  I did not add a rule that forces few topics onto one chat (never tune to one project). The lever is the prompt line "roughly one per ten messages".
- **Envie.** Project chat = "UI mockups for v1" (last typed message today 22:46), runner-up "Location saver from social media reels" (the earlier chat, which becomes
  topics of its own). Its 111 requests land in 86 topics, not 5–30; 407 agent runs (jobs and subagents) are attached to topics, 7 jobs are unattached, each with
  its reason. **Differences:** (a) 86 topics: the two chats hold ~590 typed messages over ten days and 111 requests; 35 of the 86 topics hold one typed message; many of those are topics the planner made because a message launched agent work and was plain chat otherwise (a
  message that launched work is not plain chat: without them about 20 jobs would have no home); (b) 7 tracker-started jobs have no message of a person behind them (their parent is the tracker's hidden conversation): unattached, reason says so.
  More than 3 unattached is therefore a finding: the founder's call is whether tracker work belongs under the project chat (phase 1 hangs it there in the sidebar).
- **Manta's own folder.** 18 conversations of Manta's own with no project work are left as they are (§11 Q2); 7 specialist-agent conversations are left as they are
  (§11 Q3). Those with work go to the project of their jobs/requests: the "mantaui" project has 46 topics from 10 source conversations and **no project chat yet**
  (no conversation lives in its own folder, so the first send would create it), as the spec says. A conversation whose work spans projects is split by project.
- **Statuses.** 296 topics are done (quiet ≥ 3 days, `outcome_seen_at` set so they start in Older), 1 in progress (the running work), 10 waiting, 73 open.

## Read budget

`topicUnitMessages` reads a conversation's typed messages in the db worker with a 10 s budget. On a box at load 16 the 3,446-message Cantina chat took 3–31 s
(page cache cold or warm); earlier runs at the 10 s default failed it twice and then passed (`failed: read budget`, retried by the next run; the planner now
retries a slow read once at once, and answer excerpts are read for the newest 400 messages only, which took the worst case from 31 s to 3 s). The committed runs use
`--read-ms 60000` so the report is complete; the server keeps 10 s.
