# Review: tracker handlers keep their right to close their step (#66), 23 Dec 2026

**Verdict: CHANGES REQUESTED.** Commit reviewed: `3effe3a5f5` (parent `61852cda54`). The branch tip `5508fb8aa4` is the same patch, rebased (`git range-diff`: identical).

The late binding itself is right and safe. Two things block: finished handlers lose `tracker_read`, which works today, and the commit no longer merges clean: once its conflicts are resolved, one of its own tests fails.

## The open question: does `tracker_read` reach the new refusal?

**Yes. It is a regression.** The branch (`src/server/agents.mjs`, `if (late && !job && verified.callerAgent === late.agent)`) has no exception for `read`, and it sits before the filer fall-through. Same probe on both commits, session with ordinary task metadata:

| Finished handler calls `tracker_read` | Parent commit | `3effe3a5f5` |
|---|---|---|
| task record kept, round open | accepted (filer) | **refused** |
| task record kept, round closed | accepted (filer) | **refused** |
| record pruned, round open | refused | refused (new sentence) |
| record pruned, round closed | refused | refused |

## Findings

### 1. Blocking: a finished handler can no longer read the tracker
- **Where:** `src/server/agents.mjs`, the "task-ended" branch of `trackerCallerChecked`.
- **Trigger:** a handler's task ends, its record is kept (its folder had changes), and its session is prompted again or keeps working.
- **MEASURED:** the table above. On the live box's history, 171 `tracker_read` calls succeeded this way after the task's end (29 with the round open, 142 closed).
- **Weighing:** likely (routine use) / medium: the session can't look up the item it is asked about, and the refusal is visible / fix is about one line.
- **What would pass:** `read` skips this refusal and binds as it does on main, with a test for a kept record with the round open and closed. Letting `read` work for a pruned record too is optional.

### 2. Blocking: it no longer merges clean, and its main acceptance test then fails
- **MEASURED** against `origin/main` `53754a5dc1`: conflicts in `src/server/tracker/engine.mjs` (one export line) and `src/server/tracker/AGENTS.md`. "Merges clean" was true for `5dbd74def8`, not now.
- With both resolved in a throwaway tree, `agentsTracker.test.mjs:121` ("a handler whose task record is gone ... still closes its own round") fails: #2151 adds `scope` to every caller and the test's expected value lacks it. The binding itself is correct there; the expectation is stale.
- **Weighing:** certain at merge / the required CI check goes red / small fix.
- **What would pass:** rebase, keep both `roundOfSession` and `itemsOfJobs` in the export, add the scope to that expectation, full `npm test` green. Also give #2151's "project can't be read" refusal a `check` name; after the merge the new log prints it as "unspecified" (INFERRED).

### 3. Should, not blocking: with a kept record, the refusal ignores whether the round is closed
- The design says "round closed -> falls through ... unchanged". Only the launch-row path checks that. With a kept record and a closed round, the session is told "you can still close your step with tracker_label", which is untrue. MEASURED (probe above).
- **Weighing:** likely / low: a wasted, refused call / small fix.
- **What would pass:** apply the same open-round check to the kept-record path, or drop the second half of the sentence when the round is closed.

### 4. Should, not blocking: six mutations stay green
MEASURED on the clean commit (320 pass / 0 fail each time):
- **the wiring line in `index.mjs` removed: the whole fix is off on the box and nothing notices** (most useful to cover)
- the "task ended" refusal no longer checks the agent
- it no longer checks for a running task
- a late label is accepted only when no task is running
- an unreadable launch row is ignored instead of refused
- `roundOfSession` ignores the round number, so a reopened label reads as the old round being open (the engine still refuses the close inside its transaction)

**Weighing:** a silent loss of the wiring is unlikely but would bring #66 back / a few short tests. **What would pass:** at least a wiring test and a reopened-round test.

### 5. Note, not blocking: a paused-and-resumed task's old session binds again
- `resumeJob` gives the task a new session, but the launch row keeps the first one. The old session is refused on the parent commit and bound as the late handler here, even while the new one runs. The new session is not covered once its record is pruned. MEASURED with a fake row; that the row is not updated is INFERRED from the code.
- **Weighing:** rare (0 of 129 tracker records on the box were ever resumed) / low: same agent, same item, same round / small guard.
- **What would pass:** nothing needed now; the cheapest guard is to ignore the row when a task record with its job id names another session.

## For the user's decision, not a finding
Refusing file, comment and suggest from a finished handler is settled, and I don't count it. But the design says those calls "stay refused", and that holds only for pruned records. With a kept record they work today: 113 suggestions, 20 filings and 10 `tracker_set` calls succeeded after the task's end. This change stops them.

## Correctness and isolation
- **Wrong handler or item:** not found. All 4,356 launch rows on the box have distinct session ids; the binding also needs the row's own agent, an open round, and a row not handled by Manta. The engine rechecks round and job id in the closing transaction and refuses any label but the handler's own.
- **Never-a-handler sessions** are still refused (tested).
- **Workflow vocabulary:** none added; the guard test passes.
- **Lookup cost:** uses the existing `dispatch_session` index, about 0.007 ms.

## Author's and lead's claims
| Claim | Result |
|---|---|
| Typecheck clean, 324 tests pass | Held |
| Gate: 88 of 107 late labels bind | Held; re-run on a copy of the live store, same counts |
| Merges clean | No longer true (finding 2) |
| Every refusal logged once | Held on this commit |

## Acceptance cases of the design
| Case | Result |
|---|---|
| Pruned record, open round: binds and closes with the next label | Met |
| Retired session after a tracker retry: refused | Met (see finding 5 for a resume) |
| Another agent: refused | Met |
| Round closed: falls through | Partial: not with a kept record (finding 3) |
| `tracker_file` from an ended handler: new sentence | Met |
| Mismatched call: its own sentence | Met |
| Existing tests unchanged except wording | Met |
| Real-data gate | Met |
| 48 h live check | Not checked: after merge |

## Mutations
Red, as they should be: binding removed (5 tests fail), open check dropped (2), Manta row allowed (1), agent check dropped (3), refusal log dropped (1), "task ended" sentence dropped (4). Also red, run on a merge with main at `4b5de53e4d` where one test already failed: old mismatch wording (+1), waiting rows counted (+1), `open` always true (+2). Green: the six in finding 4.

I did not swap the record source for the task list as a separate mutation; removing the row binding leaves exactly that.

## What I ran
- VM, `3effe3a5f5`: `npm run typecheck` exit 0; the four named test files 324 / 0; full `npm test` exit 0 (vitest 7,603 passed; node 13,294 passed, 0 failed, 14 skipped).
- VM, parent, reviewed commit, and merge with `53754a5dc1`: `agentsTracker.test.mjs` plus the read probes. On the merge: 78 / 1; the tracker folder's tests plus the two guards 346 / 0; typecheck 0.
- This box, live data opened read-only or copied: the gate script and the call counts above.
- Every changed line under `src/` was read in full, with its callers. The full suite was not run on the merged tree.
