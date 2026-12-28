# Owner review and replan: voice answers about a project (2026-12-28)
Reviewed: `0cf7189b` (A = `7bcf8b09` + `b7a8e114`, B = `0cf7189b`) against `d1c6a688`. Names are made up: Nora, Harbor.

**VERDICT: CHANGES. Don't merge yet. Keep the branch and replace how it chooses recent text: send the last 48 hours whole (option A, capped at 60,000 characters).**
**Not done: the replay on the real project.** This machine has neither the box's databases nor the `vr` folder. The replay below uses made-up data. `2026-12-28-voice-window-replay.mjs` gives the real counts for free on the box, and is gate 1 of the brief.

## Findings
Blocking
1. **Without a name, the newest status can lose its place.** `lookup.mjs` `ranked` sorts by number of search words, then date. Reproduced: the final report is missing with 2 of 3 sets of search words. Pass: tests 1-3 below.
2. **The writer is never told the current time** (`instruction()`), so "overnight" or "since yesterday" has nothing to count from. CONFIRMED. Pass: test 1.
3. **His objection is thrown away.** With `again`, `commands.mjs` reuses the old question, words and search words; "the 8:16 message" never reaches the lookup. CONFIRMED in code. Pass: test 5.
4. **A refused draft is announced as "not found"** (`rejected()` returns `none()`). CONFIRMED. Pass: test 6.
5. **A tracker closing line is always cut or skipped.** The activity row stops at 140 characters (`feed.mjs` `TEXT_MAX`); the event holding it whole (at most 200) is not among the kinds the lookup reads. CONFIRMED in code; that this is what cut #236 is LIKELY. Pass: test 3.
6. **True French decimals are refused.** "4,2 s" is read as 42, so it fails against a source saying "4.2 s". Reproduced. A likely cause of the refused speed-fix draft; the log holds only the kind. Pass: test 7.

Notes
- The test script prints `effort low` even when the running plugin strips it. On today's box a "low" test would silently test the default.
- A bigger prompt weakens the facts check: it still stops invented figures, less often a real figure put on the wrong event.

### What holds
- **Spec:** passages, notes as sources, two-part answer, facts check, low effort and script are built as specified; out-of-bounds list respected.
- **Privacy:** secrets and addresses are removed from the whole record before any split, and again from the answer. E-mails and numbers of 8 or more digits are removed before the final cut. New log fields hold names of readers, model, effort, times and kinds of fact only. No real name, amount or address found in the diff or commit messages.
- **Facts:** both time spellings pass, a wrong time is refused, unsupported numbers are refused.
- **Tests:** the related files pass (voice, facts, feed, index, OpenCode client, Claude plugin). Full suite not run.

### Side effects
- **Effort picked for Haiku 5.5 in a chat now applies:** correct, it is what the person chose. High levels will be slower and use more. Not blocking.
- **Another Summary model that lists `low`:** voice asks it for `low` too. Fine for a spoken answer; other small jobs are untouched.

### Does Anthropic accept `low` on the subscription login?
**Can't be settled for free.** Anthropic documents it for Haiku 5.5; nothing confirms it for this login.
**If it refuses, every voice project question fails** with "I couldn't look that up". There is no retry without the setting. Checked with the real OpenCode 2.6.7, offline, against a fake Anthropic answering 400: one request, then an error. Without the setting the same fake answered. OpenCode does list `low` for Haiku 5.5.
**So:** one real call before shipping B, plus the single retry in the brief.

## Decision
| | Covers the five points? | Seconds from end of his words | List price per answer | Risk |
|---|---|---|---|---|
| **(A) 48 h whole, 60,000 characters** | 1-3 by design; 4 and 5 are small fixes | About 6.5-8.5 median at low | About $0.0025 | Old and new statuses side by side: the writer must take the later |
| (A) at 200,000 | Same, further back | Up to 5 s more than at 60,000 | About $0.007 | Misses 8 s |
| (B) Five more rules | Only the kinds of question already seen | 5.5-7 | $0.001 | A fourth kind fails next |
| (C) Short agent | Likely | 11-16 | $0.003-0.005 | Misses 8 s by design |

All seconds and prices are estimates. Inputs:
- 3.2 characters per token (14,452 characters were about 4,500 tokens). Haiku 5.5: $0.10 / $0.50 per million up to 100,000 tokens, five times more above (library, 1 day old).
- Reading time: Anthropic published 1.6 s to first word at 10,000 tokens and 11.5 s at 100,000 ([source](https://www.anthropic.com/news/prompt-caching), 2024 models). So 60,000 characters add up to 1.6 s and 200,000 up to 6.3 s. Haiku 5.5 is probably faster: unverified. **This corrects my earlier "length is a minor factor": true at 12,000 characters, not at 200,000.**
- Base time 5.5-7 s and option C come from the previous note.
- Masking 210,000 characters in 300 records: 0.23 s (measured here).

### Replay on made-up data (no model call)
A busy project: filler reports of about 1,200 characters saying "isn't live yet", the two real situations placed among them, asked at 09:10.

| Prompt | Reply 14:56, follow-up, check 21:25 | Final report 08:16 | Closing line whole |
|---|---|---|---|
| Branch, question naming Nora | all three, in order | yes | no |
| Branch, 3 sets of words without a name | not asked | 1 of 3 | 0 of 3 |
| 48 h window, 60,000, 90 turns | all three, in order (reaches back 26.6 h) | yes | yes |
| 48 h window, 60,000, 250 turns | none (reaches back 10.2 h) | yes | yes |
| 48 h window, 120,000, 250 turns | all three (reaches back 19.4 h) | yes | yes |

**So the window doesn't replace the search.** On a very busy project the branch's passages still bring the older reply. The window goes first, passages fill in what is older.

**What stays:** passages (older records only), notes as sources, two-part answer, facts check, low effort, log, script.
**What changes:** recent text is no longer chosen by words. **Dropped:** the cut activity rows and the direct read of the last 20 messages of 4 chats, both covered by the window.

## Brief for @dev
Read `AGENTS.md`, `docs/repo-notes/voice-call.md`, `docs/repo-notes/opencode-v2-upgrade.md`, this note and its replay script. Continue the branch with new commits; keep B droppable alone. Tests first.

0. **Gate, run by the lead on the box:** the replay script on both real cases. Go on if every needle is in the window or in the branch's passages. Report characters per 24 h and 48 h.
1. **Window reader.** Over this project's top-level conversations, internal ones left out, last 48 h: the last text of each ended turn, his own messages, the running turn's texts. A `dbTasks` task that starts from the turn-end rows (indexed), with a time budget: never read every assistant row, they hold megabytes of tool output. Tracker events of the same period with their full text, state changes and closing reason included.
2. **Prompt.** Newest first, whole, until 60,000 characters; then date order. One record over 4,000 characters keeps its start and end. Whatever is older than the window's reach goes through today's ranking and passages, 12,000 characters, placed before it. Secrets are removed from each whole record before any cut.
3. **Instructions.** Give the current day and time. For one piece of work the latest status wins. For a period, name what was closed, merged or put live in it.
4. **His objection.** Always pass the call's last question and answer on the same project, with his new words exactly as said and both sets of search words. The earlier answer is not a source for the facts check. If the sources confirm it, the writer says what shows it. An identical answer after `again` is replaced by "I couldn't look that up".
5. **Refused drafts** (facts, sources, empty, unreadable): the existing "I couldn't look that up".
6. **Facts check:** a comma followed by one or two digits is also a decimal point.
7. **Low effort:** if the call fails with the setting, and not because of an abort or timeout, ask once without it, and log that.
8. **Test script:** `--sandbox` writes through a separate OpenCode (`scripts/opencode-v2/sandbox.mjs`) with this branch's plugin and an access-token-only copy of the login (`live-creds.mjs`), deleted at the end. Print the effort really sent. Accept a previous answer and an objection.

Out of bounds: new controls, messages or settings; rules that recognise "overnight" or clock times; an agent loop; a new store; the 7 s and 15 s limits; the chooser.

Tests (made-up names)
1. "What was done overnight?": work closed at 02:07 and 03:30 and a report at 08:16 are in the prompt, with the current time.
2. Forty older "isn't live yet" messages holding every search word: the 08:16 "live" report, holding none, is there and comes after them.
3. A 200-character closing reason ending in "Live 08:12" is whole.
4. Nora's reply, the follow-up and the 21:25 check are there in order, both inside the window and when 250 newer turns push them out of it.
5. After a wrong answer, "no, look at the 8:16 message": his words and the earlier answer reach the writer; the same answer is not said twice.
6. A draft with an unsupported number gives "I couldn't look that up"; a true "nothing found" keeps its sentence.
7. "4,2 s" passes against "4.2 s"; "4,3 s" is refused.
8. A secret across the start/end cut of a long record never reaches the prompt.
9. A refused `low` is asked once more without it; an abort is not.
10. The window task doesn't read tool-only rows beyond four per turn.

**On return:** send the branch to @tech-lead for owner review.

## Paid check, before anything reaches the box
**The present branch has no safe way to test `low`:** the box's OpenCode would strip it, and loading the new plugin there needs a restart. Default effort can run from the branch now, but it creates short hidden conversations in the live OpenCode, like any title does. With step 8 built, run from a separate checkout on the box:
```
node scripts/voice/answer-eval.mjs --sandbox --questions /tmp/opencode/one.json --effort low --runs 1
node scripts/voice/answer-eval.mjs --sandbox --questions /tmp/opencode/q.json --effort low --runs 3
node scripts/voice/answer-eval.mjs --sandbox --questions /tmp/opencode/q.json --effort default --runs 3   # only if low fails
```
The first call settles whether `low` is accepted. The sandbox reads the sign-in file to copy its access token; it never changes it. It restarts nothing live.

Six turns, 3 times each: Nora in both wordings; "what was done overnight" in French; the objection citing 08:16, after the wrong answer; "is the speed fix still not live"; "what did the 8:16 message say".
- **Pass:** no wrong fact in 18; Nora's answers give the reply and what is open; the overnight ones say both things are live; the objection never gets the old answer; writing at most 5 s median.
- **Cost:** 18 x $0.0025 = about $0.05 per effort, $0.10 at most.
- **If low fails and default passes,** ship default. If both fail, go to (C) and ask the user about the wait.
- **Then live:** the 32 questions plus these six: no wrong fact, median 8 s, none over 11 s. About $0.10.

## What the box update restarts
- **A alone:** manta-server only. **A+B:** OpenCode too, because it loads plugins only at start, which ends running turns.
- The normal updater restarts both whenever the release changes, even for A alone.

## Unverified
Real text volume in 48 h, real replay of both cases, Haiku 5.5's reading speed, `low` on the subscription login, and whether the writer picks the later status.
