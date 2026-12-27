# Owner review: a task that rewrites its branch (2026-12-27)
```
VERDICT: CHANGES (one blocking finding, caused by my design)
COMMIT: a6c57ba7ea, base 245949c153   CORPUS: evidence/2026-12-27-rewritten-branch/ (both files)
UNVERIFIED: @dev's full suite, typecheck and build (not repeated); no real cloud machine used
```

## Blocking
**1. Publishing can push a commit the task dropped.** `src/worker/git.mjs:139`: `if (headSha === sent || !commits) return done;`
- A task commits a private file, the box receives it, the task resets to its base and publishes. Nothing is left to send, so the machine
  answers "delivered" and the box publishes its own tip: the dropped commit. On main this publish was refused.
- Reproduced with the real code of both sides and a bare repository as the public remote. The publish answers `ok: true, pushed: true`.
- The same line causes three more:
  - a follow-up that resets to before its own base publishes the earlier round's commit;
  - somebody else's commit on the box's branch is published by a task that reset to its base;
  - a follow-up after such a reset starts from the dropped commit again (already so on main).
- The box's secret scan stops known token formats only. A private file or a plain password goes out.
- My design said "sends nothing; the box keeps the earlier delivery, as today". Wrong: before, it was refused. The design is corrected.

**Smallest fix** (tried on a throwaway copy): the machine sends its branch's position whenever the box is elsewhere.
- Return early only when `headSha === (sent ?? baseSha)`.
- With no commit after the base, the bundle holds the head commit alone: `bundle create <file> <own> ^<head>^@`. Otherwise `^<baseSha>`, as now.
- Nothing changes on the box. The publish then answers "Nothing to publish".

**What passes:** the five tests of `evidence/2026-12-27-rewritten-branch/publish-dropped-commit.test.mjs.txt`. On a6c57ba7 four fail; with the fix all
five pass. Of the existing tests in the six files below, only "a reset to the base with nothing new sends nothing" changes, on purpose.

## Checked
| Point | Result |
|---|---|
| A rewrite that drops the private commit and adds one, or squashes it away | Published without the old commit; its object is not on the public remote |
| Somebody else's commit on the branch, then a rewrite | Refused, theirs stays |
| Default branch, checked-out branch, unrelated history | Refused |
| Already published, then rewritten | Refused as not a fast-forward; the public branch does not move |
| Several rewrites in a row, then one in a follow-up | Each arrives |
| Older worker, newer box | As today: rewrites refused on the machine, nothing published |
| Newer worker, older box | This commit: the leak too. With the fix: refused by the box, nothing published |
| Code `refused`, `rewritten` kept for the checkout | Right: only a failed checkout may keep the machine for 7 days |
| Protocol wording | Matches the behaviour; no format or version change |
| Error ends "Try git_publish again" after a refusal | Not a finding: the reason is stated, a retry changes nothing and no work is lost |

Ran on a6c57ba7: rewritten 2, git 21, bundles 23, loopback 9, runner 46, agentPublish 55, all pass. Four of five mutations are caught.

## Notes, not blocking
- Dropping "the box is at this run's base" from the box's rule fails no existing test; the second new test covers it.
- If the link is cut after the box took a commit but before the machine heard so, and the task then resets and publishes, the old commit could still go
  out. It needs that cut within a moment and a reset; no fix asked.
- No private project name in the design note, its evidence, the area log or this branch.

## Next: brief for @dev
- **Goal:** what is published is what the machine's branch holds now, never a commit it dropped.
- **Start:** your branch at a6c57ba7; merge `finished-tasks-whose-last-commit` (this review, the corrected design, the new test).
- **Build:** the smallest fix above, in `deliver` of `src/worker/git.mjs`, and its header comment if needed.
- **Tests:** add the evidence file as `src/worker/publishDropped.test.mjs`. Replace "a reset to the base with nothing new sends nothing" in `git.test.mjs`
  with: it is sent, and the box's branch is at the base.
- **Out of bounds:** the box's rule, the publish route, the prompt, any new state, header or setting.
- **Done when:** the seven files above pass (six plus the new one); typecheck and the full check once, on a Freestyle VM.
- **On return:** send the branch to @tech-lead for owner review.

## Live check after the box update
On a cloud machine started after the update (an older one keeps its old worker), in a test project:
1. A small task commits a file, amends it in a later step, and ends. Its last commit is the tip of its branch on the box. A follow-up starts from it.
2. A second task commits a harmless `dropped.txt`, in a later step resets to its base, then publishes. The publish says "Nothing to publish", the branch
   does not exist on GitHub, and the task's branch on the box is at its base.

Tell both tasks to do exactly this: tasks are otherwise told not to amend. For step 2 the task must start from a commit that is already on GitHub,
or the publish has something to push.

## Round 2: 9ba6f761
```
VERDICT: SIGN OFF
COMMIT: 9ba6f761   CORPUS: the seven files, 161 tests, all pass   UNVERIFIED: a real cloud machine; the full suite is @dev's report
```
- The blocking finding is fixed as asked: one condition and one bundle range in `deliver`. The new test file is the evidence file, unchanged.
  Putting the old condition back fails four of the five tests, and the replaced one in `git.test.mjs`.
- Note, not blocking: the send after each tool step still skips a branch that is exactly at its base. The box keeps the dropped commit until the task's
  next commit, publish or end. It gets out only if the machine is lost in that time, a follow-up then starts from the box's copy and publishes, and the
  secret scan doesn't know the content. Nobody outside can set this off. Already so on main. Of 967 machine runs that started and ended
  (24-27 Dec), 9 ended with a revoked machine. If `checkpoint` is next changed: skip only when the head is `t.deliveredHead ?? t.baseSha`
  (tried: the 46 runner tests pass).
