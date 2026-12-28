# Fix design, second pass: voice answers about a project (2026-12-28)
Reviewed at `d1c6a688`. Names are made up: Nora is the person asked about, Harbor the project. Real evidence stays off this public repo.

**Choice: keep "search, then one model call", but pick passages instead of whole messages, make the answer state what happened and what is still open, and turn the writer's thinking down.** Not an agent, not a prepared state.

**Are 8 s and correct both reachable? Probably, not proven.** The right facts now reach the prompt in every replay (measured). That the writer then uses them, and that it stays right with less thinking, needs a paid check of about $0.05.

## Cause
**The lookup keeps or drops whole records by age and cuts each at its start. It never looks for the statement that answers the question.** Newer messages repeating "nothing yet" fill the 12,000 characters.

The reply was written down in three gathered records. Each lost it to a different limit:

| Record | What removed the reply |
|---|---|
| The chat message reporting it | Oldest of the name-holders: dropped, or cut to its first sentence |
| A recap of all the e-mails | Cut at 957 or 1,500 characters, just before the reply |
| The tracker task's note | Only the last five notes are read; later build notes pushed it out |

Status: CONFIRMED by a read-only replay. For the short wording its prompt has exactly the live length (14,452 characters).

### The nine bad answers
Numbered in call order; 10 is the good one. The search words are not logged, so the long wording could not be matched to one exact prompt.

| Answers | Reply in the prompt? | Verdict |
|---|---|---|
| 1, 4, 5, 8, 9 (short wording) | No. Only passing mentions: "three confirmed transfers", "since his e-mail of 14:56" | **Source missing.** Second: the writer ignored the mentions. CONFIRMED |
| 2, 6 (long wording) | In 28 replays with guessed search words: whole in 2, first sentence only in 13, absent in 13 | **Source missing or cut** (likely); mentions ignored |
| 7 (wrong fact) | Same. The recap shows the question about four transfers and stops before the reply | **Cut source caused the false statement.** SUSPECTED |
| 3 ("not found") | Same | **Facts check, probably wrong.** The refused words are not logged |

The facts check has two faults that refuse true answers:
- It compares with the *cited* sources only. A true date from another source in the prompt is refused.
- It doesn't know that 21:25 is 9:25 PM. Reproduced: "21 h 25" is refused against a text saying "9:25 PM".

All nine accepted answers pass against the whole prompt.

### Which model, and why 4-10 s
- **One model wrote all ten: the box's Summary model, Haiku 5.5.** The newest conversation is only a fallback when no Summary model works (`summaryModel.mjs` `resolveCheapWriter`). Inferred from the setting and code; the log doesn't record the model. So it is not why times vary.
- **The time is mostly hidden thinking** (inferred). On this box, 150 Haiku replies without tools fit 1.2 s + 4 ms per token. The spoken reply is about 130-170 tokens, under 2 s. The 4.1-5.8 s seen means about 700-1,150 tokens, and 10.2 s about 2,200.
- **The box can't turn it down today.** Haiku 5.5 accepts an effort level and defaults to medium; low is meant for chat ([Anthropic](https://platform.claude.com/docs/en/build-with-claude/effort), read 28 Dec 2026). Our Claude plugin strips the setting from every Haiku (`manta-claude-max/lib/config.ts:76`), a rule written for Haiku 4.5. The one-shot call drops it too (`opencode.mjs` `generateInHiddenSession`).
- Prompt length is a minor factor.

## Options
"M" measured, "E" estimated. Seconds run from the end of his words: choice 1.5 (M) + gathering 1.7 median, 4.6 worst (M) + writing.

| Option | Correct? | Seconds | Per answer, list price | Code | What can go wrong |
|---|---|---|---|---|---|
| Today | 1 of 10 (M) | 9.3 median, 14.0 worst (M) | $0.001 (E) | - | - |
| (a1) Other writer or rules only | Low: the reply is usually missing (M) | Sonnet 5.6 thinks always and is slower per token: 6 against 4 ms (M). About 10 or more (E) | $0.015-0.02 (E) | S | Same misses, dearer |
| **(a2) Passages + "happened / still open" + low effort** | **Reply in the prompt in every variant tried (M). Answer right: likely (E)** | **5.5-7 median, about 10 worst (E)** | **$0.001 (E)** | **M** | Low effort may miss nuance; then medium, about 8.5 (E) |
| (b) Agent searching in steps | Good on hard questions (E) | 3-4 steps of about 2.5 s (M per step) + writing: 11-16 (E) | $0.003-0.005 (E) | L | Misses 8 s by design; varies more |
| (c) Use a prepared state | Today's stored summary lacks the reply (M). Handoff records had it, but exist only when a chat fills up | 4-6 (E) | Paid per change, asked or not | L | Stale, or drops the detail asked about; one more store to keep right |

Replay of (a2), same 12,000 characters, no model call:

| | Today | Passages |
|---|---|---|
| Records in the prompt | 13 | 23 |
| Reach back to | about 16 h | 20-23 h |
| Direct statements of the reply | 0 to 1, usually cut | 3 or more, from chat and tracker, in 3 of 3 search variants |
| Gathering in the replay | - | 0.4-0.85 s |

Other subjects: a second person on the same project also kept his answer. Another project went from 22 to 27 records naming the subject. A third had only 2 mentions either way. Two more had none, so they show nothing.

**Existing tools.** The project's full-text index already finds the records; the loss comes after it. `llm-text-splitter` (0.1.0, March 2025, MIT) only cuts by length. Splitting on blank lines needs no library. The chooser's Meta model is ruled out as writer: the agreed rule is that excerpts never go to Meta.

**Same mistake elsewhere.** In this module it occurs three times: message cut, five-note limit, task reason cut. All are fixed here. I did not search the whole repository. The other user of the facts check (`work/contextOutput.mjs`) asks again, then falls back, so it does no harm there.
**Already saved:** nothing. Answers are not stored as facts.

## Brief for @dev
Read root `AGENTS.md`, `docs/repo-notes/voice-call.md`, `docs/repo-notes/auto-rename-oneshots.md` and this note. Tests first; they must fail before the fix. Two commits: A (steps 1-4), B (step 5).

1. **Passages** (`voice/lookup.mjs`).
   - Remove secrets from the whole record first, as today. Then split on blank lines.
   - Keep the paragraphs holding a name of the question; with no name, those holding a search word. Add a heading or a line ending in ":" just before a kept paragraph, and the paragraph after a kept heading.
   - A paragraph is at most 700 characters, cut *around* the first match. A record is at most 1,500. Mark gaps with "…".
   - Budget stays 12,000. Rank as today (names, then newest; no name: search words, then newest), but on the passages. Records with no match only fill leftover room.
2. **Tracker notes are sources of their own**, each with its date and task number, picked by the same rule from all notes of the five opened tasks. Remove the five-note limit.
3. **Answer in two parts.** The writer returns `{found, happened, open, detail, sources}`.
   - `happened`: the answer, or the last thing that did happen about what he asks, with who and when.
   - `open`: what is still awaited and since when, else empty.
   - Rule: "If the answer is 'not yet', `happened` still says what was received or settled before."
   - Code speaks `happened`, then `open`; together at most 300 characters, cut between sentences. `found` with an empty `happened` is rejected.
4. **Facts check.** Compare with every source sent, not only the cited ones; at least one valid citation stays required. In `work/contextFacts.mjs`, "9:25 PM", "21:25", "21 h 25" and "21h25" are one time. Log the *kind* refused (time, date, number, task), never the words. Also log the model, the effort and the time of each reader.
5. **Low effort for this call only.**
   - `generateTextStrict` accepts `model.variant` and passes it to the hidden session.
   - Voice asks for `low` only if the model lists that variant; otherwise nothing changes.
   - The plugin's Haiku rule stays for Haiku 4.5 and lets an explicitly chosen effort through for Haiku 5.5. A Haiku 5.5 request with no chosen variant must stay identical to today's.
   - Check with the fake-upstream harness in `scripts/opencode-v2`. If OpenCode offers no `low` for Haiku 5.5, stop and report.
6. **Test script** `scripts/voice/answer-eval.mjs`: runs the real lookup read-only for given questions and effort, prints answer and times. Questions come from a file outside the repo. Don't run it.

Out of bounds: controls, settings, screens, messages; an agent loop; a new store; the 7 s and 15 s limits; `withoutNumbers`, `forSpeech`, the chooser; any other one-shot's effort.

**Tests that fail on today's code**
- A 2,200-character recap whose reply from Nora starts at character 1,700: the reply is in the prompt.
- Nora's reply on day 2 at 14:56, then 15 newer long messages naming her ("no reply yet", status lists): the reply is in the prompt, in date order.
- The reply is in a task note followed by eight later notes without her name: it is there with its own date.
- Independent, no name: "Is the oven delivered?" with the delivery in the fourth paragraph of a long message.
- "21 h 25" passes with a source saying "9:25 PM"; "21 h 40" is refused.
- A true date held only by an uncited source passes; a number in no source is refused.
- `happened` and `open` are both spoken, in that order; `found` with empty `happened` is refused.
- Haiku 5.5 with `low` carries it; without a variant the request is unchanged; Haiku 4.5 never carries it.

**Tests to change on purpose:** "a name past character 1,500 doesn't count" and "the last five notes only" describe the fault. Keep every secrets test; add one for a secret that crosses a paragraph break.

Size: M. Update `voice-call.md` and the project-questions spec. No merge, push or deploy, no paid calls. Related tests while iterating; one full check on a Freestyle VM.
**On return:** the lead sends the branch to @tech-lead for owner review.

## Smallest paid check (not run)
1. **Writer only, after the owner review.** The two wordings 5 times each and 5 other questions twice each, at medium and at low: 40 calls. About 4,500 tokens in and 1,000 out each at $0.10 / $0.50 per million (library, 27 Dec): **about $0.04**. No voice service.
   - Low passes with no wrong fact in 20, and all 10 giving both the reply and what is still open.
   - If only medium passes, ship medium. If neither does, stop: the one-call design has failed and (b) is next.
2. **Then the live check** already defined: 32 questions, no wrong fact, median 8 s or less, none over 11 s. Add: each of the 10 says the reply *and* what is still open.

## Decision for the user, only if low effort fails
- **Right in about 8.5 s, sometimes 11 or more** (recommended): "Let me check" is already said at about 2 s.
- **Under 8 s, with a higher risk of a misleading answer.**

## Unverified
- The writer's behaviour on the new prompt; no model call was made.
- Time at low effort, and whether OpenCode offers it for Haiku 5.5.
- What the facts check refused in answer 3, and the exact prompts of the long wording.
- Which reader causes the slow 4.6 s gathering; step 4 logs it.
- If a name fills more than 12,000 characters after the event asked about, the event can still drop out.
