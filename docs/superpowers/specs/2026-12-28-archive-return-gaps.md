# Archived conversations: a deleted one stays deleted, the good copy is never dropped — spec

**Status:** for @dev, 28 Dec 2026. Item #907, part of #93. Short on purpose: two small corrections, no new screen or control.
**Builds on:** `docs/reviews/2026-12-24-fix-design-history-archive.md` (section 5 corrected with this spec), PR #2455 (open), and the mover, #93's second pull request (`9d9380d0`, not merged).

## 1. Problem

Nothing archives conversations yet, so nobody is affected today. Once the mover ships:

- **A deleted conversation comes back.** Someone deletes an old conversation. At the same moment something else touches it: a message from their phone, or a background reader. The box confirms the delete, then brings the conversation back. Its attached files are already gone.
- **The good copy is lost.** A conversation comes back from the archive different from what was stored. The archived copy is then the only faithful one, and a later tidy-up can drop it.

**It worked when** every criterion in section 3 passes. Must not get worse: a request for a conversation that isn't archived still costs no disk read.

### What was measured (28 Dec, throwaway tests on the two branches)

| Case | Today |
|---|---|
| Delete + message to the same conversation, with the archive's removal slowed by 0.3 s | Delete confirmed; the conversation is back with its subagents |
| Delete + message to its subagent, or a background read that needs the live conversation | Back, at normal speed too. At normal speed the second request also fails with "Nothing was changed" |
| Delete + message to another part of the same continued conversation | The deleted part is back, at normal speed too |
| Two deletes at once | Stays deleted, but the clean-up after a delete runs twice |
| The archive can't be written during a delete | Nothing is deleted, but the archive's raw error is passed on instead of a safe sentence |
| Mover meets a copy whose **message content** differs from the live one | Copy kept: already built on the mover's branch, with a test |
| Mover meets a copy where only the **order or time** of messages differs | **Copy dropped or written over**, although the return's own comparison calls this a failure |

## 2. Scope

**Size:** one small pull request for A, one small change on the mover's branch for B. No redesign of the return or of the mover.

**In**
- **A. A delete counts as under way**, from before its first read until it has finished or failed.
- **B. One rule for when a copy may be dropped**, the same for the return and the mover.

**Out**
- Repairing or replacing a live conversation that came back different: it means deleting live data automatically. The copy is kept, which is enough for now.
- Any screen, setting, notification or confirmation.
- Changing how deleting a conversation that isn't archived works.
- The rest of #93: pace, slow first read, release order.

**Accepted limits**
- After a return that came back different, the next message goes to the live version, and the archived one is only named in the log. Returns were byte-identical in every case measured against the real OpenCode, and every OpenCode version bump reruns that check.
- A kept copy that differs stays on disk, and its conversation is not archived again, until the user deletes it. This includes a returned conversation where the user later undoes old messages before its copy was dropped. Costs a little disk; loses nothing.
- Title and last activity are not compared: a return changes the last-activity date, and users rename.

## 3. Stories and acceptance criteria

### US-1 (P1): a conversation I delete stays deleted

1. **Given** an archived conversation with a subagent, **when** a delete and a message arrive together, in either order, **then** once both are answered neither conversation exists, live or archived. If the message was first, it may be answered before the delete is carried out.
2. The same holds when the other request is a message to the subagent, or a read that would bring the conversation back.
3. **Given** a continued conversation with two archived parts, **when** one part is deleted while a message goes to the other, delete first, **then** the message goes through, the other part is back, and the deleted part is **not**.
4. A message that waited for a successful delete gets the same answer as one sent to any deleted conversation. It is **not** reported as sent, and nothing is imported for it.
5. **Given** the archive can't be written, **when** the user deletes, **then** the conversation and its copy are untouched, no "deleted" clean-up runs, and the error is the fixed sentence "This conversation couldn't be deleted. Try again." (user-facing, 503 like the other archive errors; cause in the log only). A message that was waiting is then handled normally.
6. Two deletes at once: the "deleted" clean-up runs once per conversation.

### US-2 (P1): the only faithful copy is never dropped

7. **Given** a conversation that is live and archived, **when** the mover or a return tidies up, **then** the copy is dropped or written over only if every archived message is in the live one, in the same order, with the same type, time and content. The live one may have newer messages after them. Exception: a copy the mover made itself in the same pass may always be dropped, because the live one is then the original.
8. **Given** a copy that differs in content, in order only, in time only, or by one message missing from the live one, **when** the mover runs twice, **then** the copy is unchanged, the live conversation is not deleted, and the daily log line counts it. Check it for a conversation idle 30 days and one idle 3 days: they take different paths.
9. **Given** a live conversation that only gained newer messages, **when** the mover runs, **then** the copy is dropped, as today.
10. A user's own delete still removes both, whether or not they differ.

## 4. Requirements

- **FR-001** A delete is registered in the same place as a return in progress, so everything that already waits for a return waits for a delete. It covers the conversation and everything below it.
- **FR-002** A return whose set includes a conversation being deleted waits, then works out its set again.
- **FR-003** The registration ends on success and on failure. A delete can never leave a conversation waiting for good.
- **FR-004** No wait or read is added for conversations the archive doesn't hold.

## 5. Approach and order

1. PR #2455 merges first. It changes the same few lines.
2. **A** is its own pull request on main (`src/server/historyArchive.mjs`).
3. **B** goes on the mover's branch, in #93's next build round: the check that decides whether a copy "holds more" ignores order and time today.
4. The mover merges only with A and B in. That merge is what switches archiving on.

Nothing to migrate: no box has an archive yet. No manual step for users.

**Libraries considered**

| Need | Chosen | Considered | Why not |
|---|---|---|---|
| Make one request wait for another | The register of returns in progress, already there | `async-mutex` 0.5.0 (11 Mar 2024, MIT, 18.1 M downloads in the week to 26 Dec 2026, no advisories; stars not fetched) | It locks one known thing. Here the set is only known after a read, and the register already handles that |

## 6. Risks and open questions

- **Two requests waiting for each other.** A delete waits for a return and the reverse. Force both orders in tests, with a time limit, as PR #2455 does.
- **Not blocking, for @dev in step 3:** a delete of a still-live conversation while the mover is copying it. From reading the code, not measured: OpenCode's "deleted" can be taken for the mover's own, so the clean-up (attached files) is skipped. Recommendation: add a test on the mover's branch; if it fails, let "deleted" through while a user's delete is under way.
- Nothing for the user to decide.

## 7. Hand-off

- **Goal:** criteria 1-6 (A), 7-10 (B).
- **Must keep:** every test in `historyArchive.test.mjs` and, on the mover's branch, `historyMover.test.mjs`; two changes at once still give one import.
- **How to check:** force each ordering by holding a read or a write, never by timing alone. Each new test must fail without its fix. While iterating run `npm run test:file -- <path>`; the full check runs once, on a remote VM. Run `scripts/opencode-v2/history-archive.e2e.mjs` against the real OpenCode once for each part.
- **Settled:** the accepted limits in section 2.
