# Fix design: voice answers wrong and slow on a busy project (2026-12-28)
Reviewed at `4c5397fe`. Choice: **keep the design, read less and pick better**. Evidence is private; names here are made up.

## Causes
| Item | Cause | Status |
|---|---|---|
| 1 Wrong fact | Sources are picked by how many search words they hold (`lookup.mjs` `prepare`), so "reply", "sent", "question" outrank the person's name, and are sent in that order, not by date. The false answer repeats one agent message of 26 Dec almost line by line | Ranking CONFIRMED by replay; the exact failing prompt was not logged |
| 1b | A newer "no reply as of 21:25" was about the follow-up. With the 26 Dec message and without the reply between them it reads as "never replied". It also explains the missing "As of 26 December" | SUSPECTED |
| 1c | 142 of the index's best 200 rows are tool input or output, which the lookup throws away after opening them. Six places are opened, in rank order, whatever their date | CONFIRMED |
| 1d | "Newest conversations" come from a memory map that is empty after a server restart (`index.mjs` `recentSessions`). The log shows none read in any call since the restart. Child tasks also take the four places | CONFIRMED |
| 1e | The tracker task that tells the story was not picked: its title and reason lack the name. Its notes have it, but `work:item` leaves notes out. Old task text also carries the task's last-updated date | CONFIRMED gap, not the cause here |
| 2 Gathering | `around` opens the coordinator store for each place: 1.1 s each, six places, two at a time = 3.9 s of the 4.2-5.0 s. The search itself is about 1 s | CONFIRMED |
| 2 Writing | About 1.8 s plus 7 ms per character written (17 small-project answers, noisy). The bigger prompt adds roughly 1 s | ESTIMATE |
| 3 Not understood | Four paths give the same sentence (no call, bad input, unknown name, question too long) and the log doesn't say which. 1 of 45 logged turns | CAN'T BE TOLD; may be chance |
| 4 Count | The writer's own count is not in the cited text | SUSPECTED (the reply is not logged) |

Replay, no model: with two guessed sets of search words, today's rules used 27,000-29,000 prompt characters, 58-73% of the source text from tracker tasks, none of them the right one. The rules below gave 12,000 characters of sources and held the reply, the follow-up and the last check in date order, for both sets.

Same mistake elsewhere: `knowledge/search.mjs` also searches all row kinds, but shows the rows themselves: right as it is. Nothing wrong was saved.

## Options
| Option | Verdict |
|---|---|
| **Pick by name, then newest; drop `around`** | **Chosen.** Size M, no new cost |
| Only tell the writer "newest wins" more firmly | No: the reply can be missing from the prompt |
| Short agent run with search tools | No: 10-25 s (spec estimate). Revisit if the repeat check fails |

## Brief for @dev
Read root `AGENTS.md`, `docs/repo-notes/voice-call.md`, this note. Tests first; they must fail before the fix.

1. **Search returns message text.** `transcriptSearchIndex.search` gets `textMax`: keep only `field === "text"` rows of the 200 ranked, each with `text` cut at `textMax`, response budget 64 KiB in this mode. Pass it and the role through `transcriptIndex.mjs`. Voice uses `textMax: 1500`, limit 50. Other callers unchanged.
2. **Remove the `around` reader** and `SEARCH_PLACES` from voice. Keep the project and internal-session checks on every hit.
3. **Newest conversations from the database.** Replace `recentSessions`: this project's four newest top-level sessions (`parent_id IS NULL`, `time_updated` descending, internal ones excluded), in a db task on the `user` lane. Measured 13 ms.
4. **Selection in `prepare`.** A name is a capitalised word of the question that is also in `look_for`, except the project's own names; match names as whole words. If any source holds a name, rank by names held, then newest. Otherwise rank as today. Same first 400 characters = one source, the newest kept. `PROMPT_MAX_CHARS` 12,000, `SOURCE_MAX_CHARS` 1,500. Then sort what was kept oldest first and number it.
5. **Opened tracker tasks** (5): read `trackerEngine.read({ item })` instead of `workItem`; add the last five notes, each with its date. Put the creation date beside the task's reason. Rank them with the rule of step 4.
6. **Writer's rules**, replacing the present ones: sources are in date order, oldest first; say where things stand at the end; "nothing new" in a later source is about what was last awaited and does not undo an earlier event. State no count of your own: name the things. `detail`: at most 200 characters, only what `say` leaves out.
7. **Log** `why` on an unclear turn (`no_call`, `bad_input`, `unknown`, `too_long`, `asked`), and prompt and reply lengths per lookup. No text.

Out of bounds: controls, settings, screens, messages; `withoutNumbers`, `forSpeech`, the facts check; a chooser retry; `work:item`.

**Tests** (project "Harbor", 100 tracker tasks full of "reply", "sent", "question"; person "Nora"):
- Day 1 "asked Nora, no reply yet"; day 2 "Nora replied, three of four settled", then "follow-up sent"; day 2 evening "no reply from Nora as of 21:25". All day 2 texts are in the prompt, in date order, for three different `look_for`.
- Independent case: "Has the Bluebird contract been signed?": draft, signed, countersignature awaited.
- After a restart (empty memory map) the newest chat is read; child tasks don't take its place.
- Tool rows never reach the lookup; another project's hit never does.
- A question without a name ranks as today; "Nora a répondu ?" finds the name as first word; "PR" doesn't match "project".
- Five identical scheduled prompts count once. A task's newest note is in the prompt with its own date.

No real names in the repo. No paid or model calls. Related tests while iterating, one full check on a Freestyle VM. No merge, push or deploy.
On return: the lead sends the branch to @tech-lead for owner review.

## Repeat check (needs the user's go-ahead: paid calls)
On the box, just after a restart:
- The user's question 5 times on the real project, in both wordings, each as first and as second question of a call: 10 runs.
- 5 other questions on that project whose answers were checked by hand first, 2 runs each, and the 12 made-up ones once.
- Pass: no wrong fact in 32; no "What should I do?" in the 10; median 8 s or less and none over 11 s on the real project; nothing private said.
- Any wrong fact fails it. Two or more misunderstandings: fix the chooser from the logged `why`.

Expected: choice 1.2-2.5 s, gathering 1-2 s, writing 3.5-4.5 s = about 6-9 s (estimate).

## Unverified
The search words of the failing calls (not logged), the effect of the new writer's rules (no model call was made), the writing-time gain.
