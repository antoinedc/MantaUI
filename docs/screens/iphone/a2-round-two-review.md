# iPhone A2, round two — not ready

Reviewed `555a47de10...dcae8969a0` from a clean checkout of `dcae8969a0`. The later merge of main was excluded. The branch named for round one pointed to the base commit, not a review report; the eight findings in the brief are the checklist. No product files were changed.

| Round-one finding | Round-two result |
|---|---|
| 1. Scope Sessions to the project | **Not fixed in all cases.** Shared-workspace rename and close are gone; the ordinary folder filter works. Reuse of the main window's number can still switch the project the list shows. |
| 2. Bind credentials, addresses and the cache to one box | **Not fixed end to end.** The standalone voice sender and cache bind to one box; spoken-answer submission and retries do not. |
| 3. Preserve offline takes and Reply's conversation | **Fixed on the reviewed sender path.** A persisted take with no session sent once after relaunch on its original box in the test. An explicit Reply session bypasses lookup. The server independently keys retries by recording ID. See the in-flight box-change caveat below. |
| 4. Keep spoken answers with their own question, including Type instead | **Not fixed end to end.** Draft and confirmation recovery work. Type instead expands the same card. The answer can still disappear after it moves from recording to queue. |
| 5. Separate waiting, sending and delivery | **Not fixed.** Waiting and sending look different, but a slow send can still be marked delivered and a known failed answer can be lost on relaunch. |
| 6. Route alerts and fall back when stale | **Not fixed for warm stale decisions.** Page, report, project, and missing-item routing are covered. An already answered card can intercept a stale alert rather than falling back to its conversation. |
| 7. Start the microphone with VoiceOver | **Fixed in code.** The default accessibility action calls a hands-free start; the recorder test opens one capture on repeated activation. Actual VoiceOver and permission UI were not run on Linux. |
| 8. Record a visit once and keep Earlier stable | **Fixed.** The model test calls the visit mark twice and refreshes the project; the write occurs once and Earlier is held. |

The null-linked running job decodes with its job ID. The talk text focus and round backgrounds are wired in code, not verified on-device. `work:item` adds an optional project slug. It omits missing values; an older box's payload decodes without the field and the alert falls back to Home. The stipulated limits are not findings.

## Blocking findings

1. **Home answers can cross a box change.** `TalkDock.swift:394–430` binds the transcription but releases the resulting words to the current Home API. `HomeModel.swift:449–455` snapshots the queue for one box and can continue that queue while its API follows a newly paired one (`ProjectScreens.swift:245–247`, `MantaAPIClient+Work.swift:108–116`). The current API still reads the address and token separately (`MantaAPIClient.swift:8–21,1079–1081`). A different box refusing the question ID does not prevent the answer text from reaching that box. The normal voice sender rechecks the box before posting the prompt, but not between an awaited conversation lookup and the audio upload (`VoiceOutbox.swift:646–675,764–766`), so an upload can still begin to the former box after local removal if its pairing was not revoked.
   **Weighing:** a switch during a slow request or a multi-answer retry is plausible; wrong-recipient payloads or credentials are a privacy risk; reusing the paired-client snapshot with a box check before each send is a bounded change.
   **What would pass:** confirm, retry and upload only with the original box still paired; keep pending material local otherwise. Test a switch and removal during the await, without using real credentials.
2. **An in-flight answer can show “Answer sent.”** The phone decides delivery from a successful read where the question was absent (`NotificationOutcome.swift:176–197`, `HomeModel.swift:348–367`). The box deliberately keeps a question off that list while delivery is running (`src/server/taskQuestions.mjs:1246–1251`). Successful reads during a slow or interrupted delivery are not receipts.
   **Weighing:** slow delivery is realistic; the UI claims success and drops the saved answer before knowing the outcome; a positive status check is more work than a timer change but resolves the ambiguity.
   **What would pass:** keep “Sending…” and the answer on disk until the box confirms delivery or reports failure. Exercise an in-flight claim past the checking window and a later failure.
3. **A known delivery failure can lose the answer on the next launch.** At acknowledgement the phone removes the recording. When the box reopens the question, `HomeModel.swift:304–308,340–344` deletes the durable copy and keeps the answer only in the open screen's memory. Reopening or relaunching after seeing the failure removes the saved answer and its retry affordance. A retried queued reply that now needs a tap has the same lifetime problem (`HomeModel.swift:456–467`).
   **Weighing:** leaving a screen after a failed network action is common; spoken words cannot be recovered; keeping the saved reply through the actionable failure or confirmation states is a small state change.
   **What would pass:** a failed or newly confirmable answer survives reopening and relaunch and appears on the same question with the reason or confirmation.
4. **The queue silently evicts unsent answers.** The new shared cap (`HomeAnswers.swift:114–135`) drops the oldest entry when a twenty-first is saved, including across boxes. A queued spoken answer has already given up its recording (`HomeModel.swift:320–328`). The next screen has no copy and no explanation.
   **Weighing:** less common, but a backlog can grow during travel or across boxes; irreversible loss for a one-line eviction rule.
   **What would pass:** don't evict unresolved answers. Exercise 21 offline answers and reconnect.
5. **The project Sessions list can change owners when its main window closes.** The route keeps the tmux index, not a project folder or stable conversation ID (`ProjectScreens.swift:145–152`, `HomeNavigation.swift:26–41`). Close that window while the list is open, then open a chat in another project in the shared workspace. tmux can reuse the index; the old page then filters using the other project's folder.
   **Weighing:** closing and opening chats across desktop and phone is realistic; the wrong workspace's rows and row actions are shown; anchoring the list to a stable identity is a small fix.
   **What would pass:** retain the canonical project folder or verify the conversation's stable identity, including after index reuse.
6. **A warm stale decision alert can land on a card that no longer opens.** The router tests membership in the on-screen list (`SessionListView.swift:579–599`), which retains already answered rows (`HomeModel.swift:255–265`). Tap an old notification just after answering on the phone: the former row counts as open, so the chat fallback never runs. The decision row cannot expand.
   **Weighing:** delayed notification taps are normal; the specified fallback is bypassed; use a predicate that distinguishes actionable questions from retained receipts.
   **What would pass:** tap the alert after answering on the phone and land in the originating chat, or Home when there is no chat.

**Escalate to the user:** This is the last review round. The code still does not meet the box isolation, durable answer, and delivery guarantees. Do not treat the passing suite as release sign-off.

## Verification

- Read the change in slices: outbox, talk and pairing; question state and forms; project and Sessions routes; alerts and server wire contract; capture, focus and visual wiring; and changed tests. The only commit in the review range is `dcae8969a0`.
- Freestyle Linux Swift 6.1: **1,404 tests passed**, including all 17 round-two cases, with the whole repository mounted so the shared fixture is available. The first run with the package directory mounted by `verify.sh` did not expose the fixture and had five fixture-path errors; it did not count as a pass. No Mac or iPhone run was attempted.
- On the pinned revision in Freestyle, all 35 server feed tests, `npm run typecheck`, and the full `npm test` gate passed. The local feed check did not start because this worktree has no Node dependencies; the VM run supersedes it.
- The feed test went red when the new project field was removed in the disposable VM copy; 34 other feed tests passed. The mutation was restored.
- Four independent Swift probes failed as expected: a queued answer reached the second mock box and was removed from the first box's queue; an in-flight answer said “Answer sent”; reopening after a known failure found no saved choice; and a stale notification resolved to the answered card rather than its session. The credential race, post-removal upload, and 20-entry eviction are source findings, not real credential or network tests.
- An isolated tmux probe reproduced index reuse: the second project's replacement window took the same index when the first project's window closed. The phone's use of that index was traced in code, not exercised on a device.
- The aging spoken-message retry retains its recording ID and message ID; an already accepted note is deduplicated by the server. No product edits or release actions.
