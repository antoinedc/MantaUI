# Owner review: what moved, from the box's own records (voice T2, 2026-12-29)

## Second look: `a031dfc8`
**VERDICT: SIGN OFF. All four findings are fixed; nothing blocking.** Reviewed: `0930610a..a031dfc8`, four files. The spec now holds the decisions.

UNVERIFIED: the running server (same method as the first look); a real call.

| Finding | State | Evidence |
|---|---|---|
| 1. The week fails | Fixed | `week` read all 13 projects in 1.0 s, with titles. A test reads the query plan; another sends 500 titles per list, 10 are checked and the total stays |
| 2. Counted twice | Fixed | For every project and period, the merged count equals an independent count of git's commits. One project had none in git and one in the tracker: it is named |
| 3. Default branch not recorded | Fixed | The projects missed before are now named as merged. A test covers main only, master only, both, neither |
| 4. "Since yesterday" | Fixed | Both languages, tested |

**Real data** (13 projects, load 8 to 14 on 8 processors, read-only)

| | First, then second run | Unread | Projects with merges named | Counts |
|---|---|---|---|---|
| `recent` | 1.5 s, 0.7 s | 0 | all | right |
| `yesterday` | 1.2 s, 0.7 s | 0 | all | right |
| `week` | 1.0 s, 1.0 s | 0 | all | right |

Every sentence is within 180 characters.

**`eventsBetween`**
- Its only other caller is the project question, which reads the last 48 hours. Old and new query gave identical results for all 83 registered projects over 1, 2 and 7 days, and the new one is about 20 to 30 times faster over 2 and 7 days.
- Moving or placing an item moves its events in the same step. No event carries another project than its item's; 9 moves are on record.
- Events with no project of their own exist, all more than 10 days old. The old query found them, the new one doesn't: a difference only from about 10 days back, which no caller reads.

**The 1 s git limit**
- 40 all-project questions, 10 s apart: 2 of 520 project reads passed it (0.4%), both in one question (2.5% of questions). The two projects were named as not read. Half of the reads took under 0.5 s, 95% under 0.83 s.
- Not blocking. If "I couldn't read…" is heard often in real calls, raise it to 1.3 s; the project limit of 1.5 s still holds.

**Merge with main (`cd535878`):** no conflict, only T2's files differ. On the merged tree: `records` 22, `wiring` 10, `window` 33, `lookup` 19, tracker `engine` 322, all pass.

**@dev's two notes: accepted.** The first follows from fix 2 and is in the spec. The second changes tests only: the limit itself is still tested.

---
# First look: `0930610a`
Reviewed: `0930610a` on base `bb47ed54`, against `2026-12-29-voice-fluid-calls.md`. Real projects are described generically.

**VERDICT: CHANGES. Three blocking findings, all seen on real data. One small round fixes them.**

UNVERIFIED: the running server (the probe used its real stores, folders and secret check, in a separate process); the "what waits for you" part of `one()` on real data; a real call; French titles after translation.

## Blocking

**1. "This week" fails for every project.**
- Evidence: 2 runs out of 2, all 13 projects came back unread, in about 1.9 s. Manta would say "Nothing was merged or finished in the last 7 days. I couldn't read 13 projects."
- Cause: `eventsBetween` (`tracker/engine.mjs`) filters on the item's project, so each project's read walks every project's events. Reads are synchronous: 1.3 to 1.6 s in a row for 13 projects. Every 1.5 s limit then expires at once, and the box answers nothing else meanwhile.
- Second limit behind it: with the reads made faster, about 2,500 titles go through the secret check, which takes 3.6 s. That is over the 2.5 s limit, so every title would be lost.
- Fix:
  - In `eventsBetween`, filter on `e.project_slug`, which has its own index (`item_event_feed`), and accept optional `kinds`. `records.mjs` asks for `state-set` and `shipped` only. Measured: about 0.1 s for all 13. The unfiltered read returned the same number of rows over 7 days; closing and shipping events without their own project are all over 17 days old.
  - In `checkTitles`, check the newest 10 titles of each list and leave the rest empty. The sentences and the bar already count empty titles.
- Passes when: `week` over the box's real records reads every project within 2.5 s with titles; a test shows the query uses `item_event_feed`; a test with 500 titles sends at most 10 per list to the check and keeps the total.

**2. Squash-merged work is counted twice. This is the normal case.**
- Evidence, last 24 hours: 24 shipped tasks in three projects. 22 had their merge in the same period's git list; the commit-id rule recognised 3. Spoken totals were 77 for 67, 32 for 24 and 17 for 14. The bar also lists one piece of work under two titles.
- Cause: a squash makes a new commit, so its id never matches the task's. For merge commits only the branch tip is compared, so a task's earlier commits don't match either.
- Fix: when a project's git list has commits in the period, they are its merged work. Use the tracker's `shipped` records only when git has none. The box records `shipped` only after finding the work on that same default branch, so git already holds it. A shipped task still never counts as finished. The commit-id comparison and the `merged` parents go away. Don't match by title: the two titles differ.
- Passes when: a shipped task plus its squash under another id counts once; the same for a merge commit; a project known only from the tracker is still named; no shipped task appears under finished.

**3. A project whose clone doesn't record its default branch never shows its merges.**
- Evidence: 4 of the 13 projects have a remote but no `origin/HEAD`. One had 32 commits on the remote's `main` in 24 hours and 148 in 7 days, and was said only to have "finished tasks". Another had 25 on `master` in 7 days. Neither was marked unread.
- Cause: the landed check's strict rule was copied, as the brief asked. It is right for closing a task, too strict for saying what merged. My brief was wrong here.
- Fix: with a remote and no `origin/HEAD`, use `origin/main` or `origin/master` when exactly one exists, as is already done for a repository without a remote. Never the local branch.
- Passes when: a test repository with a remote, `origin/main` and no `origin/HEAD` gives its commits; with both or neither it gives none.

## Fix in the same round (two strings)

**4. "Since yesterday" is not fair for the last 24 hours.** At 15:00 it leaves out yesterday morning, so "Nothing was merged or finished since yesterday" can be false. Say "in the last 24 hours" / "ces dernières 24 heures". This replaces the wording in the spec.

## Departures: all four are right
- `scrub` and `sessionProject`: needed for the secret check and for questions asked in chats.
- `unreadNames`: the sentence needs names, not ids.
- `one()` returning `unread: true`: otherwise an unreadable project sounds quiet.
- Empty titles when they can't be checked: this is what the spec asks.

## Real data (13 projects shown by the box, 15 folders)
Load average was 7 to 11 on 8 processors. The candidate is the fixes to 1, 2 and 3 in a scratch copy, not committed.

| | Branch | Candidate |
|---|---|---|
| `recent` | 2.0 s first, 0.9 s after; none unread | 0.9 s, 0.6 s; none unread |
| `yesterday` | 1.8 s, 1.3 s; none unread | 0.5 s, 0.6 s; none unread |
| `week` | 1.9 s; **all 13 unread** | 0.8 s; none unread |

- `one()` for each project: 36 to 634 ms. No partial answer was over 180 characters.
- Every project with merged work is named as merged by the candidate, in all three periods. On the branch, one is missed as merged in `recent` and `yesterday`, and everything in `week`.
- Every sentence was within 180 characters. English reads naturally: one sentence for the first project, then names. The French frame is natural too; its titles stay English until T5 translates the sentence.

## Security and privacy: pass
- git takes an argument array and the shared guard. A test repository with a planted fsmonitor, hooks, pager, signature program, external diff and alias ran none of them; shell text in a commit title stayed text.
- A stored secret and a made-up token in a title were removed from speech and bar. If the check can't run, only counts remain. Logs hold error codes, no titles or names.
- No fetch, model or OpenCode call. Only T2's files changed: `records.mjs`, its test and `wiring.mjs`.

## Not blocking
- `finished` can repeat merged work on the bar when a task was closed by hand rather than recorded as shipped.
- Commit titles starting with "docs(web):" or "Merge …" sound technical. Judge on a real call before adding a rule.
- One long title can turn every sentence into a list of names. This is allowed by the spec.

## Contract for T5
```
createRecords(readers, { clock, scrub, warn }) → { moved, one }                    // already built by wiring.mjs; T5 uses ctx.records
moved({ projects: [{ slug, name }], period, signal })
  → { rows: Row[], unread: slug[], unreadNames: string[], label }                  // label: the period used; an unknown period is "recent"
one({ project: { slug, name }, signal }) → Row | Row & { unread: true } | null     // null: read, and nothing there
Row = { slug, name, at: ms | null, merged: string[], finished: string[], running: string[], waiting: string[] }
sayMoved(result, { language, room = 180 })          → { say, full, names }         // pass moved()'s result whole
sayPartial(row, { name, language, room = 180 })     → { say, full, names }         // pass one()'s result as it is, null included
withoutRefs(text) → text
```
- Array lengths are the true counts. A title can be `""`: not checked, or past the tenth. Never print a title from a row; use `say`, `full` and `names`.
- `merged`: git's commits in the period, or the tracker's shipped tasks when git has none.
- `say` may hold English titles. In French, translate `say` for at most 1.5 s, check it is still within 180, else say `names`. `full` goes to the bar as it is.
- An abort rejects both reads with the signal's reason. Other read failures never reject: they come back as unread.
- `sayPartial` already includes "I can't read everything yet" and "I'll tell you the rest". Add neither, nor a project prefix.

## Tests run on the branch
`records` 18 of 18, `wiring` 10 of 10, `lookup` 19 of 19, `window` 33 of 33. The full suite was not run here.

## Next: brief for @dev
> **Goal:** fix findings 1 to 4 of this review on the T2 branch.
> **Own:** `voice/records.mjs` and its test; in `tracker/engine.mjs`, `eventsBetween` only, with a test beside its existing ones. **Forbidden:** everything else.
> **Settled:** the fixes as written above, and the contract. No title matching, no worker thread, no new setting.
> **Checks:** tests `records`, `wiring`, `window`, `lookup`, tracker `engine`; then the full check once on Freestyle.
> **Report:** the commit, each "passes when" with its test, and anything left out. Made-up names only.
> **On return:** send the branch to @tech-lead. The second review covers these four points and re-runs the real-data check.
