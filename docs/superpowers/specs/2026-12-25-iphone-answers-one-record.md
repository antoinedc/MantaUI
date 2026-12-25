# iPhone answers: one saved record per answer, until the box says what became of it (25 Dec 2026)

Adds to `2026-12-23-iphone-app.md` (step S2, brief A2). Read against `3ce3f162`. Closes the six blockers in
`docs/screens/iphone/a2-round-two-review.md`. No new control, setting or screen.

**Choice:** keep every answer in `VoiceOutbox`, on the phone's disk, tied to one box. Delete it only when the box says
the answer arrived, or the user has seen why it didn't. The box gets one small read; it already stores the outcome.

## 1. Root cause
Findings 1 to 4: CONFIRMED in code. One answer lives in up to five places: the recording, `queuedHomeAnswers`,
`sentHomeAnswers`, `HomeModel.tried` and `HomeModel.states`. Each hand-over deletes the previous copy, and none of them
owns the outcome.

| Finding | Where it starts |
|---|---|
| 1 other box | `HomeAPI.box` asks for "the box paired now" on every call (`MantaAPIClient+Work.swift:108`). `flushQueue` fixes `box` once, then awaits. `MantaAPIClient.live()` fixes the address but reads the token per request. `VoiceSender.process` doesn't recheck between finding the conversation and uploading |
| 2 "sent" too early | `AnswerPress.delivery` returns `.delivered` when the question is off the list. `listOpen` hides every question being delivered (`taskQuestions.mjs`, `!q.delivering`) |
| 3 lost on relaunch | `gaveUp` and `flushQueue` remove the disk copy and keep the answer in `tried`, which is memory |
| 4 eviction | `AnswerQueue.add` ends in `.suffix(20)` |

5 and 6 are separate, small and CONFIRMED (section 6).

## 2. Options
| Option | Verdict |
|---|---|
| **A. Extend `VoiceOutbox`, add one box read** | **Chosen.** A spoken answer is already a record there, with its box in it. Atomic writes, file protection, no cap, unreadable records left alone. Removes two queues and `tried` |
| B. Repair `AnswerQueue` (no cap, keep failures) | No. Two stores still hand one answer to each other, which is where 3 came from |
| C. No box change: send the same answer again and read the reply | No. It works on today's box (a repeat is `unchanged`), but it is a write used as a question: if delivery failed in between, it submits again without a tap. It also can't tell "dismissed" from "store unreadable" |
| D. Longer timer on the list | No. Absence is never proof; a delivery may run 10 minutes |

**Libraries considered** (no new component; listed because a queue is an obvious thing to import)

| Candidate | Checked | Verdict |
|---|---|---|
| [SwiftQueue](https://github.com/lucas34/SwiftQueue), MIT | GitHub search, 25 Dec 2026: 421 stars, pushed 2026-12-03 | No. It schedules and retries jobs; our gap is knowing the outcome, and `VoiceOutbox` would remain beside it |
| GRDB.swift, MIT | From the iPhone spec, 23 Dec 2026: 8,790 stars, pushed 2026-12-11 | No. A handful of small records |
| SwiftData | Not researched | No. A second store beside the recordings |

## 3. The record
`VoiceRecording` gains one optional value. A tapped or typed answer is a record with no audio. `sessionId` stays
`AnswerPlace(boxId, project, key).id`, so the box is part of its identity.

```swift
var answer: OutgoingAnswer?      // nil: a voice message, or a spoken take not submitted yet
struct OutgoingAnswer: Codable, Equatable, Sendable {
    enum Stage: Codable, Equatable, Sendable { case waiting, taken, confirm, failed(String) }
    var reply: DecisionReply
    var shown: String
    var stage: Stage
}
```

| Stage | Means | Card shows (existing words) | Leaves when |
|---|---|---|---|
| `waiting` | Saved; the box hasn't acknowledged it | "Sending…" during the request, else "Waits here. Sends when your box answers" | Acknowledged, refused, or needs a tap |
| `taken` | The box has it; outcome unknown | "Sending…", for as long as that is true | Section 4 says delivered, failed or closed |
| `confirm` | Spoken; the box wants a tap | The tap card | Tap: `confirmed`, back to `waiting`. "Not yet": `answer = nil`, words stay on the talk bar |
| `failed(why)` | The box said no, or gave up | Open card, "Couldn’t send: …", choice kept | The user sends again or dismisses. Never resent by itself |

**Rules**
1. Save before the first request, online too. One path for tapped, typed and spoken.
2. One submitted answer per box and question. Save the new one, then remove the one it replaces.
3. **Delete only when:** delivered; a tracker question returned `ok: true` (it is stored in that call); the user dismissed
   the question and the box agreed; the question is closed and its reason was on screen; or the box no longer knows the
   question (section 4). Deleting also removes other takes for that question. No cap, no age limit on `waiting` or `failed`.
4. Unreachable, 401 or a changed box leaves the stage as it is. Only a decoded refusal makes it `failed`.
5. A `failed` record whose question isn't in the **full** needs list (not the project-filtered one) uses today's line
   "Couldn’t send “…”: …". It is deleted the next time that screen opens after the line was shown, not before.
6. `TalkRecordings.shown` skips records with an `answer`: the card shows them. Voice sending keeps ignoring answers.

**Who sends.** One app-wide `AnswerSender` beside `VoiceSender` owns send, retry and outcome checks, one at a time per
record. Home and the project page only draw from the outbox, so two open screens can't both send or disagree. It runs
from the existing `VoiceAutoSend` triggers (connected, app active, every 30 s), on a Home load, and 1, 2, 3 and 4 s after
an acknowledgement. Oldest first; stops when the box can't be reached.

**Removed:** `AnswerQueue`, `QueuedAnswer`, both `UserDefaults` keys, `tried`, `sent`, `acceptedAt`, `serial`,
`confirmDelivery`, `askTap`. None of this is on main, so there is nothing to migrate.

### One box, as one value
```swift
struct BoxBinding: Sendable { let boxId: String; let isPaired: @Sendable () -> Bool }
```
- Built from **one** Keychain read of id, address and token. `isPaired` is true only while the stored credentials equal
  that snapshot. The client made with it has a fixed address and token.
- `HomeAPI` and `VoiceTransport` get a bound form that checks `isPaired` **immediately before every request**: send,
  dismiss, outcome read, conversation lookup, upload, transcribe, prompt. If false it throws `BoxChanged`, and the record
  stays as it was. The check sits in the transport, so it also covers the gap after joining audio.
- A record goes only through a binding with its own `boxId`. Same box paired again with a new token: a new binding
  picks it up.
- A card's answer is bound to the box the card was **read from** (`shownBox`), not the one paired at the tap. A reply that
  lands after a switch updates its record, never the new box's screen.
- `MantaAPIClient`'s default token provider returns the token only if the stored address is the client's own. The same in
  `BoxRESTClient` if its default is the same. `MantaAPIClient.background()` uses the snapshot.

## 4. How the phone knows
**New read, `agents:question-get`**, input `{ id: string }`:

```ts
interface TaskQuestionRead {
  question: TaskQuestion | null;  // as in the store, any state; null: the box has no such question
  closed: string | null;          // why it takes no answer any more (dismissed, settled, lapsed, failed), else null
}
```
- Reads the store **strictly**: an unreadable store is an error, never `question: null`. Writes nothing.
- `closed` is the sentence `answer()` already refuses with (one shared helper). A withdrawn question gives its stored `error`.
- No capability id: an older box answers "unknown rpc channel", which `BoxCapabilities.isUnknownChannel` recognises.

For a `taken` record, in this order:

| Read | Result |
|---|---|
| Any error | Unknown. Stay `taken` |
| `question: null` | Forgotten. Delete quietly: a failure reopens a question for up to 7 days and closed ones are kept 7 more, so this is an old, finished answer |
| `closed` set | "Already settled · …", then delete (rule 5 if no card) |
| `delivering` set, or `delivery == "continue-pending"` | Still sending. Stay `taken` |
| `state: "answered"`, same answer | **Delivered.** The only road to "Answer sent" for a question |
| `state: "answered"`, another answer | "Already settled · it was already answered" |
| `state: "open"` | `failed(error ?? "Your box didn’t deliver it.")` |

`continue-pending` matters: the box marks the question answered while the task is still finishing, and can reopen it.
The same table reads the reply to `agents:question-answer`, which has the same fields.

**Older box, without the read:** the card says "Sending…" and never "Answer sent" unless the answer call itself returned a
delivered question. Listed again after the acknowledgement: `failed`, with the reason. Still off the list 8 days after the
acknowledgement, on a successful read: delete. On the next visit the row is gone, as today. Updating the box fixes it.

## 5. Box removed or signed out
Records stay on the phone, unseen and unsent, and go only if the same box is paired again. That is what voice messages do
today. No new text or step. See the question at the end.

## 6. The two small ones
- **5, Sessions.** The route carries the project's **folder**, not the window number. `openSessions` reads the folder once,
  with the same client, right after the box names the conversation, and shows the existing error if there is none.
  `ProjectSessions.rows` takes `folder`. A tmux number is used only at that moment.
- **6, stale alert.** The router asks `HomeModel` whether the question can be **opened** (listed and not a done row), after a
  load. Otherwise its conversation, else Home.

## 7. Tests, one per finding
Each must fail on `3ce3f162`. New names use new types, so @dev first writes the scenario against today's code and keeps the red output.

| Finding | Test |
|---|---|
| 1 | `testABoxSwitchDuringARetryKeepsTheOtherAnswersForTheirBox`: two waiting; switch during the first send; box B gets nothing, the second is still saved and goes when A is back |
| 1 | `testARemovedBoxGetsNoUploadAfterTheConversationLookup`: remove during the lookup, and again during the join; no upload, take still saved |
| 2 | `testAnAnswerStillBeingDeliveredNeverSaysSent`: off the list, `delivering`, past every look: "Sending…" and on disk. Then `continue-pending`: same. Then answered: "Answer sent" and gone |
| 3 | `testAFailedAnswerSurvivesARelaunchAfterItWasSeen`: tapped, and a waiting spoken one that now needs a tap |
| 4 | `testTwentyOneOfflineAnswersAllArrive`: 21 across two boxes, relaunch, reconnect; each box gets its own, once |
| 5 | `testAReusedWindowNumberKeepsTheProjectsOwnSessions` |
| 6 | `testAStaleAlertForAnAnsweredQuestionOpensItsConversation`: with the answered row still on screen |
| Box | `question-get`: open with an error, delivering, continue-pending, answered, each closed state, unknown id, unreadable store (an error); the file is unchanged after each |
| Older box | `testAnOlderBoxNeverSaysSentWithoutProof`: unknown channel; relisted with an error becomes `failed` |

## 8. Left out on purpose
- **Tracker question whose reply was lost on the way:** the resend says "already settled, answered on another device". The
  answer did arrive; the words are slightly wrong. Rare and visible.
- **Answer from a notification:** not saved by the app. A failure there already shows a notification with the reason and
  your words. It gets the box binding only. After its 18 s of checking, a later failure shows on Home without the words.
- **Phone storage full:** the record lives in memory and is still sent, as for recordings today.
- **Removal while a request is already on the wire:** it reaches the box it was meant for.
- **Another device answering at the same moment:** the phone may first show "already sending your answer".

## 9. One merge, not a split
Shipping Home first would mean hiding its answer buttons and the card's microphone, then putting them back: extra work, and
not the approved Home. Box and phone can be built in parallel; either may merge first. Release the box first.

## 10. Brief for @dev: box
```
GOAL: add the read `agents:question-get` exactly as in section 4 of
docs/superpowers/specs/2026-12-25-iphone-answers-one-record.md. Small.
BASE: origin/main, own branch.
OWNS: src/server/taskQuestions.mjs, agents.mjs, rpc.mjs, their tests; src/shared/types.ts (TaskQuestionRead).
BUILD: a strict, read-only lookup by id returning {question, closed}; reuse `wire`. Move the refusal sentences of answer()
into one helper both use, sentences unchanged. The existing get() reads loosely (unreadable looks like missing): don't
use it here and don't change it. A missing or non-string id gives question:null.
DON'T: change answering, delivery, the sweep, listOpen, or what any existing channel returns; add a capability id; touch
mobile/.
CHECKS: the "Box" row of section 7; existing tests unchanged and green with
`npm run test:file -- src/server/taskQuestions.test.mjs` and `src/server/rpc.test.mjs`; `npm run typecheck`; one full
`npm test` at the end (Freestyle where a key exists, VM deleted).
DONE: branch, commit, what each test proves, what wasn't checked. Then @tech-lead reviews.
```

## 11. Brief for @dev: phone
```
GOAL: replace the phone's answer code with one saved record per answer, and close review findings 1 to 6. Large.
READ: docs/superpowers/specs/2026-12-25-iphone-answers-one-record.md (all), docs/screens/iphone/a2-round-two-review.md,
AGENTS.md, mobile/native/AGENTS.md.
BASE: iphone-a2-home, with this spec's commit merged in. The box read may not be there yet: build to section 4, fake it.
OWNS: mobile/native/ only. Expected: VoiceOutbox, HomeAnswers, HomeModel, HomeParts, TalkDock, NotificationOutcome,
NotificationAnswerService, AVVoiceCaptureDevice, VoiceRecordingSurface (VoiceAutoSend), MantaAPIClient(+Work),
BoxRESTClient, HomeNavigation, ProjectScreens, SessionListView, their tests, Package.swift.
ORDER, one commit each:
 1. Failing tests for the six findings; keep the red output.
 2. BoxBinding and the bound transports (finding 1).
 3. The record, AnswerSender and the outcome table (2, 3, 4). Delete everything in "Removed" in the same commit.
 4. Sessions by folder (5). 5. Stale alert (6).
SETTLED: decision logic stays Foundation-only so it runs on Linux; `failed` never resends itself; 401 leaves the record
as it is; "Answer sent" for a question comes only from the table; no cap; no migration.
DON'T: add a control, setting, screen or new sentence (if one seems needed, stop and report); change voice-message
behaviour beyond the box check; touch transcript rows, generated Swift, project.pbxproj by hand, src/, tags; push
`spec-the-new-iphone-app-from`; merge.
CHECKS: section 7. Existing tests may change only where they assert removed behaviour; list each, notably
testAnAcknowledgedAnswerIsSentOnlyOnceItStaysOffTheList. Search shows no use left of AnswerQueue, QueuedAnswer, askTap.
Linux: Swift 6.1 `swift test` with the WHOLE repository mounted (verify.sh mounts only the package and five fixture
tests fail). It can't compile SwiftUI files: say so.
LEAD RUNS ON THE MAC: `ios-mantaui` test-unit on the branch, then the simulator: answer online; answer in airplane mode,
kill, reconnect; a delivery that fails, kill, reopen (choice and reason still there); a project's Sessions; a stale alert.
DONE: branch, commits, red-then-green output per finding, changed old tests with reasons, what wasn't checked. Then
@tech-lead reviews.
```

## 12. Question for the user
**Remove a box while answers or voice messages are still unsent: what happens to them?** Recommended: keep them on the phone,
unsent, and send them only if you pair the same box again (what voice messages do today; nothing to build). Alternative:
delete them on removal, which needs a warning in the removal dialog. Doesn't block the build.

## Not verified
No Swift was compiled or run for this note. Findings 2, 3, 6 and the queue half of 1 have the reviewer's failing probes; 4, 5 and
the rest of 1 were traced in code. `BoxRESTClient`'s default token provider was not read. The live event socket's address and
token handling was not reviewed.
