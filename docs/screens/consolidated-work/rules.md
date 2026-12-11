# Topics and background messages: the rules

Status: design rules from round 4 (2026-12-10), **not approved scope yet**. Mockup: `mockup-r4.html`. Reasoning and open decisions:
`decisions.md` (round 4 section). Write the developer brief from this file once the founder signs off; anything marked
**(proposed)** needs the founder's OK before it goes into a brief.

## Words used here

- **Project chat**: the one long chat with Manta per project (rounds 2-3). The founder never starts or clears one.
- **Topic**: one piece of work or one subject inside the project chat. It is the box's existing *request* record (request
  tracking), with a title, a status and the messages that belong to it.
- **Plain chat**: messages that belong to no topic.
- **Chip**: a topic's button above the composer. Selecting it shows only that topic and sends your next message there. Every active topic has one; the row scrolls sideways, and up to two Waiting-on-you chips stay pinned at its start (round 5, `chips-r5.md`).
- **Background message**: anything that reaches the project chat without the founder typing it: scheduled follow-ups, results
  of background tasks, plugin completions, webhook deliveries, tracker and forge events, messages from other agent sessions, the
  box's own notices.

## 1. Topic status

| Status | Means | Chip | In All topics |
|---|---|---|---|
| Waiting on you | A question or decision for the founder is open in this topic | Red, “?”, first | Waiting on you |
| In progress | An agent, a background task or a live check-in is running for it | Sidebar's pulsing blue dot | In progress |
| Open | Nothing is running and nothing waits on you, but it isn't finished (a brainstorm between replies) | Grey dot, after the others | In progress |
| Done | Finished; outcome posted | No chip | Done, then Older |

The status is computed from facts (open questions, running work, live check-ins, the done mark). Only **Done** is set by a
decision (section 4).

## 2. Where a message goes

Checked in this order; the first that applies wins.

1. **A chip is selected** → that topic, always. Manta's reply goes there too.
2. **You answer a topic's question card** → that topic.
3. **No chip selected** → Manta decides between plain chat, an existing topic and a new topic, with the rule in section 3.
   - If it is about an **existing** topic, Manta does not make a new one: it answers in plain chat and shows
     “Looks related to *topic* · Move it there” (round 3). Nothing moves until the founder clicks.
4. **Moving by hand**: ⋯ on a message → Move to topic… (round 3), with Undo. “No topic (plain chat)” is one of the choices.

Background messages follow section 6, not these rules.

## 3. When a topic starts

Manta makes this call each time it answers a message sent with no chip selected. **When in doubt, it makes a topic**: a topic
nobody needed costs one chip that closes itself after three quiet days (section 4), while a missing topic loses track of work.

**It becomes a topic when any of these is true:**

1. Manta hands work to an agent, starts a background task or subagent, or sets up a check-in for it.
2. It asks for something to be made or changed (code, a mockup, a document, a plan, a release), even if Manta does it itself.
3. It is open-ended thinking the founder will come back to: a brainstorm, a plan, comparing options, choosing between
   approaches.
4. **Promotion:** a plain-chat exchange reaches its **third round** on the same subject (three of the founder's messages,
   each answered). Manta makes it a topic and moves the earlier messages of that exchange into it.

**It stays plain chat when** it is answered in one reply and leaves nothing to follow: a factual question, a status or
“how do I” question, a yes or no, a one-line instruction about how Manta should behave (“shorter answers”).

**What the founder sees when a topic starts**

- From one message: Manta's reply carries the topic card (round 3) and the chip appears.
- From a promotion: one line under Manta's reply, “This became a topic · *title* · with the 2 earlier messages about it”,
  plus the card and the chip. The earlier messages stay where they are in the whole chat; they now also show when the topic
  is focused.
- **(proposed)** “Keep as chat” on that line, until the founder's next message: undoes the topic and returns its messages to
  plain chat. Why: Manta's call is a judgement and will sometimes be wrong; one click to reverse it is cheaper than ⋯ → Move
  on each message.
- **(proposed)** ⋯ on any plain-chat message → “Make this a topic”: starts a topic from that message by hand.

**Examples (Envie)**

| Message (no chip selected) | Result | Why |
|---|---|---|
| “which map provider do we use on iOS right now?” | Plain chat | One factual answer |
| “how many restaurants have menus right now?” | Plain chat | One factual answer |
| “addresses get cut off on quotes, put them on two lines” | Topic, Dev builds it | Work handed to an agent |
| “draft the App Store description for 2.4” | Topic, Manta writes it | Something to be made, even without an agent |
| “let's brainstorm how Envie could earn money from restaurants” | Topic, no agent | Open-ended thinking |
| “should we switch iOS to Mapbox?” → “how much would it cost?” → “would it look the same as the web?” | Plain chat for two rounds, then a topic “Switch iOS maps to Mapbox?” | Third round on one subject |
| “remind me what the reviewer said about the menu reader” | Plain chat, with “Looks related to *Read menus…* · Move it there” | About an existing topic |

## 4. When a topic is done

**Who decides:** the worker reports, Manta decides, the founder can always undo by writing.

1. **The agent reports finished.** An agent's task ending is a fact the box records. It is the trigger for Manta to look,
   not the decision: a build is usually followed by a review and a fix round.
2. **Manta marks the topic Done** when all of these hold: no agent work is running or queued for it, nothing waits on the
   founder, no live check-in is running, and Manta judges the ask answered. It posts the outcome card (asked, conclusion, how
   long, links) into the chat and the chip leaves.
3. **The founder never has to confirm.** Done does not wait for an “OK”. If the result needs the founder (pick a mockup, approve
   a merge), it is **Waiting on you**, not Done.
4. **Writing reopens.** A message sent with the topic's chip selected, sent while it is focused, moved into it, or answering it
   reopens it (status back to In progress or Open, chip back). (Round 3, accepted.)
5. **The founder can close it in words**: “that's done” or “drop the map filters”. Manta marks it Done (or “Stopped · you
   dropped it”) and posts the outcome. No button is drawn (a “Mark done” control stays a proposal, as in round 1).

**Edge cases**

| Case | Rule |
|---|---|
| Work finished, founder hasn't looked | Done anyway. The outcome card waits under “Since you were here”. |
| A topic with no agent work (brainstorm) | Done when Manta sees a conclusion (a decision, or the work moved into another topic): outcome = what was decided. |
| A topic that goes quiet without a conclusion | After **3 days** with no message and no work, Manta closes it with a “Where it stood” card (what was settled, what was left open). Writing reopens it. |
| Waiting on you for days | **Never closes by itself.** It stays red in the chips and in Needs you until the founder answers or drops it in words. |
| An agent failed or stopped and Manta can't continue | Waiting on you, with the reason and what Manta suggests. Not Done. |
| Several pieces of work in one topic | Done only when the last one has ended (as Linear waits for the last linked pull request). |

## 5. When a topic clears

- **Chip:** leaves the moment the topic is Done.
- **Chat:** the outcome card stays in the chat for good; nothing is deleted.
- **All topics → Done:** until 2 days after the founder first saw the outcome (round 2-3 rule), then **Older**. Older and ⌘F
  keep every topic reachable.

## 6. Background messages

**Default: they go to Manta, not to the founder.** A background message is no longer drawn as a chat message. Manta reads it
and does one of four things:

| Manta's call | What the founder sees |
|---|---|
| Nothing worth your attention | Nothing in the chat. It is kept under **Handled quietly** (below). |
| Progress on a repeating check-in | Its **live card** updates (section 7). |
| Something you'd want to know: a finished outcome, a failure that changes your plans, a reminder you asked for | One short message from Manta, in plain words, in the topic it belongs to. Never the raw payload. |
| A decision only you can make | A question card in the topic: the topic turns Waiting on you and appears in Needs you. |

Manta's reply to a background message is shown only when Manta chooses one of the last three. Background messages never
interrupt a turn the founder is in (today's defer-while-busy delivery stays).

**Handled quietly (proposed)**: the quiet ones stay inspectable, in two places only:
- inside the topic they belong to, as a folded “Handled quietly · N” under Agent work, one line each (time, source, what
  it said, what Manta did);
- for ones that belong to no topic, a “Handled quietly · N” section at the bottom of All topics.
⌘F finds them too. They follow their topic when it clears.

**Work started from a background message** makes a topic like any other, with “Started from *source*” on its card.

### What each source does

| Source (exists today) | What the founder sees |
|---|---|
| Repeating scheduled check-in (a follow-up on a cron, e.g. every 30 min on a deploy) | The topic's **live card**, updated in place. A finding that needs you → question card + Needs you. |
| One-off scheduled follow-up the founder asked for (“remind me at 5”) | A chat message (the founder asked to be told). |
| One-off scheduled follow-up Manta set for itself (“check the PR tomorrow”) | Nothing, unless what it finds is worth saying. |
| Background task result (an agent's task ended) | Inside the topic's Agent work. A chat message only when the topic is Done (outcome card) or the result needs you. |
| Plugin result (a plugin run finished) | Handled quietly. A chat message if it failed in a way that blocks the topic, or the founder asked for it and is waiting. |
| Webhook delivery | Handled quietly, unless the webhook's own instructions say to tell the founder or what it reports needs a decision. |
| Tracker or forge event (an item filed, checks failed, a review requested) | Handled quietly; a chat message if it breaks something the founder is waiting on; Needs you if it needs a decision. |
| Message from another agent session | Handled quietly; surfaced only if it changes the founder's plans. |
| Box notices (usage limit, retry, resumed) | Handled quietly; the topic card says “paused until 15:00” while a limit holds its work. |
| Routine runs | Unchanged from step 1: a card in the project, a Needs you item if a run needs the founder. Not in the project chat. |
| Agent suggestion offers | Unchanged (already their own card). |

## 7. The live progress card

For a repeating check-in on something long-running (a deploy, an App Store review, a long job). One card per check-in,
belonging to its topic.

- **Content:** what is being watched, the latest status in one line, “checked 14:30 · next 15:00”, and a folded
  “Earlier check-ins · N” list (time + one line each). Repeated identical results collapse into one line (“14:00-15:30 · no
  change”).
- **Updates in place.** A check-in with no news only changes the time on the card; nothing moves and nothing new is posted.
- **Real news moves it to the end of the chat.** When the status changes, the card leaves its old place and reappears as the
  last item, so the latest state is where the founder looks. There is never more than one copy.
- **In the topic's focus:** the card is pinned at the top, under the focus line.
- **On the chip:** the usual blue dot while it runs; red with “?” if a check-in needs the founder. The chip's label doesn't
  change.
- **When the watched thing ends,** the check-ins stop and the live card is replaced by the topic's outcome card (if that was
  the last thing running) or by its final status.
- Without status changes the card never moves, however often it checks.

## 8. Removed

- The “Personal” thread for chats outside any project (rounds 1-3). Not designed for now.
