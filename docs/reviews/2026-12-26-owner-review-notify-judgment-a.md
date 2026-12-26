# Owner review: notifications by judgment, Brief A

VERDICT: **CHANGES**, two blocking findings
COMMIT: `0a165ae696`; diff read from `c1dff0b4a9`, 24 files, every changed line.
RAN: 692 related tests, all pass (340 on the route, news, pushes, questions and limits; 352 on the add-on, lead instructions, project identity and question capture). Five throwaway probes on the real modules, with a fake clock and a fake gateway.
UNVERIFIED: typecheck and the full suite (the lead runs them); a real phone; the add-on inside a running OpenCode; how often a project's chat gets woken.

## Blocking

**1. Manta's own conversation, and every agent's own, can't notify for a question of a task it started in a project.** `notifyRoute.mjs:73`
- Evidence: the box files those conversations under its "Box" project, so `own` is `box-…` while the card's project is the task's. Probe with the real project registry: "Not sent: that card isn't an open question of this project."
- It happens every time. Such a conversation is the only judge of that question (spec §3.2), and a job that posts its result to a chat is not news, so after Brief B nobody pushes it with its answers. My spec caused this: it said "of that project" and forgot the conversations with full reach.
- Smallest fix: skip the project comparison when the caller's reach is `all` (`agentsEngine.projectScope`, the existing rule for these conversations). A project's chat stays refused for another project's card.
- Passes when: a test with the real registry sends for Manta's own and an agent's own conversation, for a question card and a blocked-end card (`review:`), and still refuses a project's chat.

**2. When the phone push fails, the reply says "Sent" and the question can't be sent again.** `push.mjs` `sendPush`, `notifyRoute.mjs:80-91`
- Evidence: gateway answers 503, user away. Reply: "Sent. 1 notification went out…". Second call with the gateway back: "Not sent: the user was already notified of that question." The gateway was called once. `sendPush` logs the failure and returns nothing, so the release of the reservation never runs.
- Likely on any network or gateway failure. After Brief B this push is the only one.
- Smallest fix: `sendPush` and `dispatchNotification` report a failed immediate phone send. No registered phone and a parked push are not failures. When the phone failed and no desktop got it, the route releases the card, doesn't count it, leaves the news waiting, and replies "Not sent: the phone couldn't be reached. Try again in a few minutes."
- Passes when: a test gets a 503, then a retry sends once; the same for a push without a card; no phone registered still counts as sent when the desktop got it.

## The lead's checks

| Check | Result |
|---|---|
| Restart between note and post | Holds: the post is written down with its news before it is sent, and retried under the same id |
| Unreadable session kind | Holds: sends |
| Two calls for one card at once | Holds: one push |
| Answer or withdrawal during the send | Holds except note 2 |
| Send fails after the reservation | Finding 2 |
| Shape of the card push | Holds: same fields as today's alert plus three (`card`, `urgent`, `source`) the gateway drops. Not tried on a phone |
| Card of another project | A project's chat is refused; too strict for finding 1. If the box can't place the caller at all, the card is accepted: right, only the user receives it |
| Private or cross-project | Nothing found. News is read by exact project, and news with no project never enters a chat |
| Tool text, lead's instructions | Word for word the spec's in both versions; `card` is last |
| Upgrade in place | No change to what the add-on keeps in memory, and no stored data to migrate. See note 3 |
| 15-minute change | Built as asked; the tests cover both limits and how they count |
| Beyond Brief A | No setting, screen or control |

## Notes
Do 1 to 4 in the same round: each is a few lines.
1. **One incomplete read drops a waiting question for good.** The Needs-you read returns an empty list when a source fails; both the watch and the news pass take that as "answered". Probe: one short read, then 2 hours with no post. Rare, and the question stays in Needs you, so not blocking. Fix: mark such news as dropped, not told, and put it back when the same entry is open again.
2. **Question answered while its push is being prepared, user at the desk:** the cancel runs before the push is parked, so the phone still gets it later. A window of moments. Fix: when a parked card push falls due, check that its question is still open.
3. **New add-on with an older server** (an add-on-only install, or the moments between the two restarts of an update): the push goes out but the tool returns nothing. Fix: `res.message ?? "Notification sent."` in both versions.
4. **A task repeating the same message later is dropped, while the reply says it was passed on.** Probe: same text a day later, no second post. Fix: ignore a repeat only while the first is still waiting.
5. A file sent by a subagent of a tracker task isn't matched to that task, so it makes no news. It stays in Ready.
6. `cancelDeferredMobileForSession` is now used by tests only: remove it in Brief B.

## What Brief B must add
1. Branch from A after this round. Finding 1 is a precondition.
2. The box's own send for a question with no chat records neither `card=` in the log nor the card as notified. A chat opened later would push it again, and §6 would count it as missed. B records both when the push goes out, not when it is handed over.
3. That send waits in memory for up to 2 minutes, or while the user looks at the project, and its news is already marked told. A restart then loses it. B keeps the news until the push is out.
4. A routine run's question is not news yet: the news looks only at background tasks that report to no chat. B's part 3 must feed it.
5. The reminder "No notification was sent" and the news heading become true only with B: release A and B together, as planned.

## Next
@dev, same branch, one round (size S): findings 1 and 2, notes 1 to 4, each with its test. Settled: the limits, the wording of the tool, the news design. Out of bounds: Brief B, device routing, the gateway, the apps. Run the related tests while building and the full check once at the end. Report the replies for a failed send and for both kinds of conversation in finding 1.
On return: send the branch to @tech-lead for owner review. Then Brief B.

## Round 2 (last)

VERDICT: **SIGN OFF**
COMMIT: `0c005228`; read every changed line of the fixes (`10daa944`, `5690059d`). The merge of main is the automatic one, nothing edited by hand.
RAN: 547 related tests, all pass (project reach, route, news, pushes, watch, pings, tracker, add-on harness), and one probe of the box's own send.
UNVERIFIED: full suite and typecheck (the lead runs them); a real phone.

| Point | Result |
|---|---|
| Finding 1, reach | Fixed. Only a conversation with the existing full reach skips the project check; it is asked only when the projects differ. A project's chat is refused, and so is one whose reach can't be read. Tasks and routine runs of a project are turned away before this check. Tested with the real registry, for a question and a blocked end |
| Finding 2, failed phone push | Fixed. Card released, nothing counted, news still waiting, one push on retry. If the news pass runs during the failed send it sets the news aside; the next read of Needs you (5 minutes at most) puts it back |
| Every live phone refused by Apple = failed | Right: nobody got it |
| Dead token = no phone | Right: the token is removed, so a retry can't help |
| Note 1, incomplete read | Fixed, and it survives a restart: the mark is stored with the news. News already posted, or whose question was notified, never comes back |
| Seam with Brief B | One gap, for B. Probe: a question withdrawn while the box holds its push is refused when it comes back, and never sent. Harmless for chats. Added as Brief B point 9 |

NEXT: the lead's full check, then Brief B from `0c005228`. A is still not released without B.
