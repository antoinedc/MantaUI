# The iPhone app: technical spec (23 Dec 2026)

Design: `docs/screens/iphone/proposal.html` (v7, approved, all nine controls) and `decisions.md`. Read against main `979472c639`.
Anything not on that page is out of scope: no extra control, setting or phone-only text. If one seems needed, stop and ask.

## 1. What exists (traced)
- The box already answers Home: `work:home`, `work:project`, `work:item`, `artifacts:*`, `agents:needs-you`, `needs:context` (`src/shared/workTypes.ts`). The phone calls none of these. Ordering and words are pure code in `src/renderer/work/homeView.ts` and `src/shared/workWords.mjs`; `workWords.fixture.json` was made to pin the iOS port.
- Answers: `agents:question-answer`, `agents:item-wait-answer {holdSeq}` (a repeated identical question answer is accepted as unchanged).
- Push: `push.mjs` builds `answers` for a lone question; `src/gateway/apns.mjs` drops them, hardcodes `apns-push-type: alert`, and sets no badge.
- Recording (#512): built on `iphone-a-recording-survives-a-ph`, in review. `VoiceOutbox` has states `draft` / `waiting`; its id is also the box's note id.
- Merge card: `agentMerge.mjs` raises `box: {kind:"merge", key, sha, base}`. Its options are Merge / Don't merge.
- Result today = newest `handler-report` note since the newest ended run started (`work/feed.mjs:361`). So it can be the reviewer's, and hand-offs outside the tracker have none. Measured, last 7 days: 1,822 finished runs left commits; 842 (46%) had a note from their own run. The notes sampled are full of branches, commits and test names.

## 2. Decisions
| Topic | Choice | Rejected, why |
|---|---|---|
| Plain Result | The agent ends its final message with one line `Result: <what changes for the user>`. The box stores it on the run. No model call | Rewriting old notes with a model: a second author, cost, can be wrong |
| Whose Result | The EARLIEST ended run whose `code_version` equals the card's `sha`, same project. No match or no plain line: no Result | Newest on the item: the reviewer's. Same branch: may describe an older commit |
| Action kind | The box sends `act {kind, confirm}` per question | Guessing from text on the phone |
| Card updates | One ActivityKit token per card, sent through the existing gateway | Broadcast channels: made for large audiences. Server start: needs an alert |
| Question buttons | A notification service extension registers a category per question | Fixed categories: can't carry each question's own labels |
| Home words | Swift port tested against shared fixtures | Box-rendered sentences: would fork from desktop |

## 3. Contracts (all additive)
Times are milliseconds everywhere, with one exception: C7's `staleAt` and `dismissAt` are Unix **seconds**.

Capabilities, appended to `boxCapabilities.mjs` and `BoxCapability`: `question-act-1`, `question-push-1`, `work-overview-1`, `merge-result-1`, `spoken-1`. Home uses the existing `work-reads-1`.

**C1 Result.** `item_run.result_text TEXT NULL`, added by `ALTER` as `auto_routed` was. Parsed at run end from the last line matching `^Result: (.+)$`; one line, max 300 characters, existing secret redaction. `WorkItem.result.text` prefers it, else today's note. The merge question gains `result?: {text, itemId, number}` on `TaskQuestion`, copied when the card is raised. It must not be part of the `box` object (that object is the card's identity). The same field is drawn on both clients, under the label "Result".

**C2 Action kind.** `act?: {kind: string|null, confirm: boolean}` on `TaskQuestion` and `NeedsYouItemWait`, computed at read time from current settings.
- Source of kind: merge card `merge`; settings card `settings`; tracker hold `held.act.kind`; captured question: the kind the settle check found, now also kept when the question stays with the user. No new model call.
- `confirm` is false only when the kind is known, the settings are readable and the level is Auto or Tell me (or the kind is `close-item` or `wait`). Ask, Never, unknown and unreadable are true. `act.option` is the one answer the kind describes. `confirm:false` covers that answer only; any other choice or free text needs a tap. An alert's `confirm` is false only if every answer it offers is covered.
- Both answer calls accept `via?: "voice"` and `confirmed?: true`. Voice + confirm without `confirmed` returns `{ok:false, code:"CONFIRM_REQUIRED", error}` and changes nothing. Absent `via` = today.

**C3 Spoken message.** `opencode:prompt` accepts `spoken?: {noteId, recordedAt}` (ms). The box records it as message metadata and tells the model when it was said. One prompt per `noteId`: a repeat returns the first result. Lead guidance: a spoken yes to an Ask action is answered with a question card, never by acting. Limit: for actions other than merge and settings this is instruction, not a lock.
- The app sends spoken messages with `delivery: "steer"` or none, never `"queue"`. It never sends a spoken answer through `opencode:question-reply`.

**C4 Alert push** (`POST /push`, existing auth). Optional payload fields: `answers: string[]`, `answerRef: {type:"question"|"wait", id, holdSeq?}`, `confirm`, `badge` (integer ≥ 0), `timeSensitive`, `target`. The gateway maps them to the envelope, `aps.badge`, `aps.interruption-level: "time-sensitive"`, and `mutable-content: 1` when `answers` exists. Over 4,096 bytes: drop `answers` first, then shorten the body; never fail the alert.
- Badge = the box's Needs-you total: `box.needs` from `work:counts` (also in `work:home`). It counts open questions, tracker questions, proposed changes, chats waiting for an answer or a permission, and tasks that ended on a decision. The app (A1) sets the icon from `work:counts` → `box.needs` on opening and after each answer. It must not use `count` from `agents:needs-you`, which also includes finished work to review. Without `work-reads-1`, the app leaves the number as the last alert set it. When it falls to a new value with no alert due, send a badge-only push. `timeSensitive` only for a question whose asking run is stopped on it; the app asks no permission beyond iOS's own.
- **Badge-only push:** immediate priority (Apple's default, 10), plus `apns-expiration: 0`. A power-saving priority could deliver an old number after a newer alert. Without the expiration, Apple may store it for an offline phone, where it keeps one notification per app and usually the latest: the number would replace a waiting question. A phone that was offline gets the right number from the next alert, or when the app opens.
- **Boxes in use today already send `answers` and `target`**, with no `answerRef` or `confirm`. The current app ignores all of them. The new app shows answer buttons only when `answerRef` is present, and a missing `confirm` counts as `true`.
- `target` keeps the shape the box sends today, which the desktop also reads: `{kind:"decision", key}`, `{kind:"artifact", id}`, `{kind:"failure", itemId, number, runId}`. An unknown kind or a null key opens `sessionId`, else Home.
- Per-token results are `{token, ok, prune}`, plus `reason` (Apple's word, e.g. `TooManyRequests`) when `ok` is false. The box logs the reason, never the token.

**C5 Card token.** `push:register-activity {activityId, token, startedAt}` → `{ok:true}`; `push:end-activity {activityId}` → `{ok:true}`. Store `~/.manta/activity-tokens.json` through `statePath()`: `[{activityId, token, startedAt, lastSentAt, lastHash}]`. Bad token: `{ok:false, code:"INVALID"}`. Same hex rule as `isValidApnsToken`. Pruned on a dead token or 8 h after start.

**C6 Overview.** `work:overview` → `{v:1, at, needs, ready, running, finished, projects:[{name, mark:"needs"|"ready"|null}], more, target:{kind:"question"|"artifact"|"home", id?}}`. Same counts, names and order as Home, max 8 names of 40 characters, `more` = the rest. Encoded limit 3 KB, tested; drop names from the end, never counts.

**C7 Card push** (`POST /push-activity`, same auth, one token per entry). Body `{box_id, tokens, event:"update"|"end", state:<C6>, priority:5|10, staleAt, dismissAt?}` → the same per-token results as `/push`. Topic `<bundle>.push-type.liveactivity`, type `liveactivity`, `aps {timestamp, event, content-state, stale-date, dismissal-date?}`. Never an `alert`. Errors: 400 invalid, 401, 413 too large, 503 no key.
- `staleAt` and `dismissAt` are Unix seconds, as Apple expects; milliseconds answer 400. "Dismissed at once" is `dismissAt` = now.
- The gateway has no time limit on Apple's answer, so the box puts its own on the call and never has two sends in flight for one card.
- Priority 10: `needs` or `ready` changed. Priority 5: counts, names, heartbeat every 10 min. At most one send per 15 s, latest state wins; identical state is not sent except as heartbeat.
- `staleAt` = sent + 30 min (1,800 s). Box ends the card at 7 h 50 with a `stopped:true` state, dismissed 4 h later (+14,400 s). Quiet for 15 min: end, dismissed at once.
- Cost per card for 8 h: 48 heartbeats plus changes; no model call.

## 4. Compatibility
| Pair | Behaviour |
|---|---|
| New app, old box | No `work-reads-1`: today's session list, with the existing update-box note. Other ids missing: that part is hidden; every voice answer needs a tap |
| Old app, new box | Ignores new fields; alerts look as today |
| New box, old gateway | `answers` dropped (as today). `/push-activity` 404: log once, retry hourly; the card goes stale and says so |
**Release order in every step: gateway, box, desktop, app.** A human pushes each tag.

## 5. Steps and acceptance
**S1 Nothing lost, questions answered** (N2, N5, N8, N9, N13; gateway + box + app). Depends on #512 merged.
- Airplane mode, record, kill the app, reconnect hours later: exactly one message, with its spoken time. A failed typed message still waits for Retry. Another box paired meanwhile: not sent there.
- Heard words show 4 s with Fix and Don't send; VoiceOver on: wait for a tap. No words recognised: Try again and Type instead.
- Locked phone: a one-choice question shows up to 3 options plus a text reply; `confirm` ones require unlock. More options, several parts or a grouped alert: tap opens the app. Failed or stale answer: a local notification says so.
- Spoken yes with `confirm`: nothing happens until the question's own button is tapped; the box refuses if bypassed.
- Icon number equals the desktop's Needs you, and returns to 0 when answered on desktop.

**S2 Home and project page** (app). Home order, words and project order match desktop on shared fixtures. Session list lives in the project's Sessions. The seven listed items are gone; Terminal, usage and re-sign-in remain. Large text and VoiceOver pass. Old deep links still open.

**S3 Lock screen card** (N15; gateway + box + app). All seven states of the decisions table; at most 160 pt; one card after reopening; swiped away stays away until next day; tap goes question, else ready, else Home.

**S4 Talk from outside** (N7; app). One `AudioRecordingIntent` behind Action button, lock screen control and Siri, with a listening card, feeding the S1 outbox. Depends on S1, S3's extension target, and trial T1.

**S5 Spoken replies** (N3; app). Reads Manta's displayed reply word for word with the iPhone voice, only if that turn was spoken and headphones or car audio are on. Stop, unplugging or starting to talk ends it. Never the loudspeaker.

**S6 Reading** (N12; box + desktop + app). Report in desktop order; page notes on the same spots, sent as one message; Result under a merge question on both. Fixture: author run then reviewer run on one item gives the author's; no line gives today's card.

**Recovering:** designed separately by @product-designer (`2026-12-22-fix-design-failed-tasks-recover.md` covers the engine). Seam: `WorkStatusState` and `workWords`. S2 renders the box's status words and must tolerate an unknown state. Desktop and phone wording ship in one release. S2 must not ship its own "Recovering".
**"Starting a project":** not a dependency.

## 6. Real-iPhone trials (smallest first)
**How trial builds get pushes.** The gateway talks only to Apple's production server. A build installed from the Mac by cable is development-signed: its pushes are refused and the box deletes its token. So:
- **T1 needs no push:** cable build.
- **T2 and T3: a TestFlight build** of the trial branch, started by a human. It needs the B1 gateway release, but not B2 or B4: a one-off script on the box posts to `/push` or `/push-activity` with the box's own gateway token. Internal testers get the build automatically, so say in its notes that it is a trial.
- **Daily app work:** cable build for everything except pushes. To check one alert, send it to the development token from Apple's Push Notifications Console. It replaces the TestFlight app on that phone, and Manta's alerts stop there until TestFlight's is back.
- **Rejected:** a development/production mark on every token. It changes the app, both token stores, the box and the gateway to serve only developers. Reconsider if TestFlight waits hold up the work.

- **T1, before S4:** throwaway build, record from the Action button on a locked phone, 10 times plus one incoming call. Pass: 10 playable files. Fail: the button opens the app; ask the user.
- **T2, start of S3:** fixed test card, one working day, log sent and shown times for both priorities, and reopen replacement. If counts lag over 30 min, revisit heartbeat and stale time. Also: phone in airplane mode, send a question, then a card update, reconnect. The question must still arrive; if it doesn't, card updates get `apns-expiration: 0` too (Apple's pages don't say whether cards share the one stored slot).
- **T3, start of S1:** extension-registered buttons on a locked phone, 10 different questions in a row. If labels are missing or swapped, fall back to text reply plus open. With a Focus on, one `timeSensitive` question must still show.

## 7. Libraries considered (npm and GitHub, 23 Dec 2026)
| Need | Candidate | Version, date | Licence | Weekly downloads | Stars / last push | Verdict |
|---|---|---|---|---|---|---|
| APNs | apns2 | 14.0.0, 2026-11-17 | MIT | 218,579 | 174 / 2026-11-17 | No: the gateway's sender works; this adds two headers and one body |
| APNs | @parse/node-apn | 8.2.0, 2026-11-01 | MIT | 605,387 | 221 / 2026-12-09 | No, same |
| APNs | node-apn | 3.0.0, 2020-11-09 | MIT | 8,502 | not checked | No: old |
| Phone storage | GRDB.swift | version not checked | MIT | n/a | 8,790 / 2026-12-11 | No: a handful of recordings; #512's folders suffice |
| On-device speech | argmax-oss-swift | version not checked | MIT | n/a | 6,500 / 2026-12-18 | No: the box transcribes; changing it wasn't approved |
| Waveform | DSWaveformImage | version not checked | MIT | n/a | 1,274 / 2026-05-17 | No: the app has one |
Card, intents, speech and notifications use Apple's ActivityKit, AppIntents, AVSpeechSynthesizer and UserNotifications. Hand-written: the word port, because the text must equal the desktop's.
Apple pages read 23 Dec 2026: [card pushes](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications), [card limits](https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities), [APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns), [recording intent](https://developer.apple.com/documentation/appintents/audiorecordingintent).

## 8. Risks
- Apple gives no number for its hourly allowance (T2). Per-question buttons from the extension are not described on the pages read (T3).
- Few merge cards show a Result at first: only runs after S6's box release write the line.
- `project.yml` changes need the project file regenerated on the Mac; app briefs run one at a time.

## 9. Briefs for @dev
**Signing, for A1 and A3** (Apple and Codemagic pages read 23 Dec 2026)
- **A1, time-sensitive alerts:** add `com.apple.developer.usernotifications.time-sensitive` = true to `MantaUI/MantaUI.entitlements`. App target only, not the extension.
- **By hand, before A1's first TestFlight build** (Account Holder or Admin): developer.apple.com, Certificates, Identifiers & Profiles, Identifiers, `com.antoinedc.mantaui`, tick **Time Sensitive Notifications**, Save, Confirm. This invalidates existing profiles; the TestFlight build already makes a new one each time.
- Don't add it to the `enable-capabilities` line in `codemagic.yaml`: that tool's list has no such capability, and the line's fallback would hide the error.
- **Each new extension needs its own App ID and App Store profile:** A1 `com.antoinedc.mantaui.notifications`, A3 `com.antoinedc.mantaui.widgets`. The brief adds a "create if missing" step to `codemagic.yaml` (`app-store-connect bundle-ids create`) before `fetch-signing-files`, which already picks up IDs that start with the app's.
- Proof: the signed build's entitlements list the key, and T3's Focus check passes. Without the key or the tick, `timeSensitive` alerts must not be counted as working.

Common: base `origin/main`, one PR each. Read this spec, root `AGENTS.md`, and `mobile/native/AGENTS.md` for app work. Forbidden for all: `delegate.mjs` except where named, `src/server/handoff/`, transcript row ids, generated Swift, any unapproved control, tags, deploys, merges, `git stash`. Targeted tests while iterating (`npm run test:file -- <path>`); one full check at the end on Freestyle via `fs-run.sh`, VM deleted. Swift: `ios-mantaui` `test-unit`. UI work follows the modern-web-guidance rule. Return branch, commit, what each test proves, what wasn't checked; then @tech-lead reviews.

| Brief | Build | Owns | Extra checks | Needs |
|---|---|---|---|---|
| **B1 gateway** | C4, C7 | `src/gateway/` | a payload with none of the C4 fields gives a byte-identical envelope; size and 4xx cases; badge-only carries `apns-expiration: 0` and no other push does; `reason` on a refused token | none |
| **B2 box: questions** | C2, C3, box half of C4 | `push.mjs`, `work/pings.mjs`, `work/pingReads.mjs`, `taskQuestions.mjs`, `settleCaptured.mjs`, `tracker/settle.mjs`, `rpc.mjs`, `types.ts`, capabilities | every kind × level; unreadable settings; same note twice; `target` unchanged for the desktop; Apple's `reason` logged without the token | contract only, parallel with B1 |
| **B3 box + desktop: Result** | C1, agent instruction line | `work/schema.mjs`, `runItem.mjs`, `feed.mjs`, `agentMerge.mjs`, run-end hook in `delegate.mjs`, `DecisionCard.tsx` | author/reviewer fixture; card identity unchanged; old store upgraded | after B2 (shared files) |
| **B4 box: overview** | C5, C6, box half of C7 | new `work/overview.mjs`, `activityPush.mjs`, wiring | 3 KB, throttle, 7 h 50, quiet end, restart, old gateway; load gate; `staleAt` and `dismissAt` sent in seconds; a gateway that never answers | B1, B2 |
| **A1 app: S1** | outbox auto-send, N2, N5, N9, N13; T3 first | voice files, app delegate, new notification extension, `project.yml`, `MantaUI.entitlements`, the iOS signing step of `codemagic.yaml` | S1 list; signing notes above; `answers` without `answerRef` shows no buttons; icon number set from `work:counts` `box.needs` on opening | #512, B1, B2 |
| **A2 app: S2** | Home, project page, word port | new Home/Project files, navigation, removed screens | shared fixtures; S2 list | A1 |
| **A3 app: S3** | card extension; T2 first | new widget extension, `project.yml`, the iOS signing step of `codemagic.yaml` | S3 list; signing notes above | A2, B4 |
| **A4 app: S4** | intents; T1 first | new intents files | S4 list | A3 |
| **A5 app: S5** | spoken replies | new speech file, Manta chat hook | S5 list | A2 |
| **A6 app: S6** | report, notes, Result | new reading files | S6 list; the one-Notes-button branch merged | A2, B3 |

Parallel: B1 with B2. B3 and B4 can overlap the app work. App briefs go in order A1 to A6; A5 and A6 may swap with A3 and A4.
