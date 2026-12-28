# Owner review: the ask record (hidden trial, brief 1)

VERDICT: **CHANGES**
COMMIT: `19d9d3641a` on `asks-hidden-trial-1-of-4`, against `docs/superpowers/specs/2026-12-26-asks.md` sections 2 and 9.
CHECKED: every changed line; the 28 tests of the folder re-run, all pass; seven made-up cases run against the real engine and store. "Probe" below means one of those.
UNVERIFIED: the full suite (taken from the report); reading time on a long real conversation; how often each case happens (this machine has no real data).

The base is sound: calls are proven, all or nothing and repeatable, a failure never blocks a launch, nothing is written with an empty list, and every query uses an index. Criteria 3, 4, 5, 8 and 10 are met. Criterion 9 fails in the case of finding 2. Three of the four blocking findings are gaps in my spec, not departures from it.

## Blocking
Each makes the trial measure the wrong thing.

**1. A call ties every waiting message to every ask.** `engine.mjs`, end of `apply`.
- Probe: two messages waiting, two asks opened: four ties instead of two. Both lines then count as merged and neither ask as clean, though the lead did it right. "Show in the conversation" would open at the wrong message.
- Probe: the user adds a new request while Manta works; Manta then only updates the sub-line of the old ask. The new request is tied to the old ask and never appears in a note again.
- Passes when: operations take `messages` (spec 2.2); with several waiting, an unnamed `open`, `add` or `none` is refused with the list; `now` changes a sub-line and decides nothing; criterion 11 is a test; the second probe leaves the new request in the next note.

**2. A run or card made in the same step as the ask stays without one.** `engine.mjs` `resolveLink`; `store.mjs` `putLink`.
- The spec tells the lead to do both in one step, so this is the normal path. The launch can't know an id that doesn't exist yet.
- Probe: the run and card stay at "none" after the ask is saved. The list says "Nothing running" while the run is live, and `finish` is accepted with the run still going.
- Passes when: a launch can name the ask by its title, the row waits, and saving the ask fills it; cards and deliveries of that reply are filled when it names exactly one ask; criterion 12 is a test in both orders.

**3. The sub-line can't be scored, and can be false.** `store.mjs` `update`; `engine.mjs` `view`, `link`; `text.mjs` `subLine`.
- Only title and state changes are kept, so the new 90% bar has no history to read.
- Probe: a second run launched without a sub-line still shows the first run's text.
- Probe: a run that ended at 15:54 gives "Nothing running since 13:54", the time of the last edit.
- Passes when: every change of the sub-line is an event with its run; a run linked without `now` clears it; "since" is the later of the last run's end and the last change; criterion 15 is a test.

**4. A request typed as a slash command can't become an ask.** `engine.mjs` `typed`.
- Probe: `open` is refused with "only for a message the user wrote". Such a request is always missed.
- Passes when: the engine uses the box's existing rule for "did the user type this" (`createUserStarted`), the note shows the command as typed, and criterion 13 is a test for both a command and a skill.

**5. Brief 2 has nothing to call for two of its jobs.** `routes.mjs`, `engine.mjs`.
- The note has no route, and nothing answers whether a conversation gets the tool (`enabledFor` takes a project, and Manta's own chat has none).
- Passes when: `GET /api/asks/note` and `offeredTo(sessionID)` exist as in the contract, with a test each.

## Should, in the same round
**6. Undecided messages are lost at a handoff.** Probe: the note in the new conversation is empty. This counts against the "missed" bar, because the next reply is made there; 38 of the study's 94 asks span several conversations. Passes when: criterion 14 is a test, reading only the conversation just before, through the existing handoff thread.

**7. The word check refuses ordinary names.** Probe: refused "Upgrade to Node.js 24", "Next.js speed", "State-of-the-art search", "Docs/help page wording", "CSV/PDF/Excel export". A refusal costs a step and gives a worse title, but loses nothing. Passes when: these five pass, and `app.tsx`, `App.tsx`, `package.json`, `src/server/index.mjs`, `feat/calendar` and `asks-hidden-trial-1-of-4` are still refused, by rule and not by a list of names.

**8. The note reads up to 1,000 full records at every reply.** The user waits for it. It needs the user's messages (the read can filter by type) and where the last reply started. Passes when: `noteFor` reads one page of user messages and one small newest page.

## The five questions
| | Answer |
|---|---|
| 1. All tied to all | Yes, it distorts Merged and Clean, and later the opening point. Name the message now |
| 2. Card in the same step | Likely enough: it is the path we tell the lead to take. The launch is the worse half |
| 3. Handoff | It matters for "missed". Fix now; it is small |
| 4. Slash commands | Wrong. The user typed them; count them |
| 5. "Node.js" | Real but harmless. Fix in passing |

## NEXT: brief for @dev, round 2 (same worker, same branch)
- **Goal:** the trial measures the lead's record-keeping, not gaps in the record.
- **Read first:** this review; spec sections 2.1 to 2.5, 2.10 and "The contract of brief 1", on branch `can-one-line-per-user-ask`.
- **Build:** findings 1 to 8. Update the folder's README to the contract.
- **Own:** `src/server/asks/`, its wiring in `index.mjs`, the four tables in `requests/store.mjs`. The tables were never released: change their creation, no migration.
- **Not:** the tool, launches, handoff text, the gate script, any screen or model call.
- **Settled:** the names and shapes in the contract; briefs 2, 3 and 4 use them.
- **Done when:** each "passes when" above is a test. Independent case: three messages and two asks, one message about both, one about neither.
- **Checks:** the folder's tests while working; the full check once, at the end, on a Freestyle VM.
- **Report:** commit, results, deviations.
- **On return:** send the branch to @tech-lead for owner review.

**For the running briefs:** brief 3 passes `named` through as given (id or title) and treats `how: "waiting"` as tied. Brief 4 adds the sub-line measure from `ask_event` `now` events. Both rebase on round 2 before they are reviewed.
