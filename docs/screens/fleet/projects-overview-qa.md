# Fleet · Projects overview — design check of the build (PR #1790)

Build: branch `build-fleet-projects-overview-v1`, head `d8a41438`. Compared against `projects-overview.html` (First version) and
`projects-overview.md` (round 3 is the final word), state by state.

**Evidence:** Dev's 12 captures in `projects-overview-captures/` (busy / waiting / quiet × 1280 / 900 × light / dark) and a read of
`FleetProjects.tsx` + `src/shared/fleetProjects.mjs`. I took no new captures: the 12 cover every state in the brief, and the open points
are visible in them or in the code. Not checked: the loading, summary-being-written, summary-failed and box-unreachable states (none of the
captures shows them; their copy in the code matches the note word for word), and keyboard focus order. I read the order from the DOM and it
matches AC-32.

## Verdict

**Close. Four small changes, no blockers.** The round-3 changes are all in and correct:
- there is no Ended today section anywhere;
- the heading is a bare "Quiet";
- Working now shows the agent's name only, with one line per task, time and Open session;
- the Capo line reads exactly "Nobody is working on Capo right now — it's waiting on your decision." It appears only for a waiting
  project with nobody running. Otherwise the line is "Nobody is working on <Project> right now."

Light and dark both read well at 900 and 1280. Nothing scrolls sideways.

## Changes for @dev

1. **P2: a Quiet line can claim something still needs you when nothing does.**
   - *Where:* Quiet, a project whose newest ended task stopped on a decision that is no longer waiting. Busy scenario, Capo: "Test
     transcript exports with real audio: It stopped to ask for a decision.", shown under "Nothing needs you right now."
   - *Expected:* the note says Quiet shows "what happened last", and the page's rule is to say "waiting on you" only when that's true.
     The user asked specifically that decision wording never makes them think they must decide something they don't.
   - *Built:* the ended task's Fleet outcome sentence, verbatim.
   - *Fix:* in the Quiet line only, when that task ended on a decision and no decision for the project is waiting, show
     "Last work: <title>" and drop the outcome sentence. All other endings keep "<title>: <sentence>".
2. **P3: a capital letter after the colon in Quiet lines.**
   - *Built:* "Review the pricing page wording: Its report is in the chat that asked."
   - *Expected:* one sentence, as in the mockup ("…: the pricing page wording was reviewed.").
   - *Fix:* lower-case the first letter of the outcome sentence when it's joined after "<title>: ". These sentences are the box's
     own fixed strings (It / Its …), so this is safe. Leave task titles as they are: "Paused by you: Split trading settings by market"
     is fine.
3. **P3: an agent with several tasks has no markers before its task lines.**
   - *Where:* Working now, e.g. Dev with two tasks.
   - *Expected (mockup, `.jobs.multi`):* when an agent has more than one line, each line starts with a 5 px dot in the faint text
     colour (`--tx3`, top 7 px), with the text indented 12 px. With one line, there's no dot.
   - *Built:* plain lines. They read as one wrapped sentence at 900 px when a phrase is long.
4. **P3: the Waiting on you label uses a different icon from Needs you.**
   - *Where:* the project status label.
   - *Expected:* the same mark as Needs you's "Waiting on you" label (`AlertCircle`, a circle with "!"), which is what the mockup
     draws. One label should look the same on both pages.
   - *Built:* lucide `Hand`.
   - *Fix:* use `AlertCircle` at size 13.

## Deviations judged

- **No "New chat" button on the empty state: accepted.** The sidebar's New chat is one click away, and the empty-state text already says
  "Ask Manta for something in a chat". A button here would only duplicate it. The mockup is updated to match.
- **Only the newest open question is shown: accepted.** The mockup only ever showed one question line, and Needs you lists them all. It
  would be nice for the line to end "· and N more" when there are several, like the decision card does. That's a suggestion, not a
  finding.
- **Dev's tasks listed newest first:** this is spec AC-23. The mockup listed them oldest first, so its example order is updated to match.
- **The decision card is headed by the task's title ("Test transcript exports with real audio"), not the question:** this is spec
  AC-24, and it's what Needs you shows for a task that ended on a decision. Accepted. *Suggestion:* when the box has the question text,
  showing it would say what to decide, but that needs data the card doesn't have today.
- **Times written as "9m" / "18m" (the mockup says "9 min"):** this is the formatter the Agents rows already use. Accepted for
  consistency.
- **The Quiet heading is 14 px semibold (the mockup uses 16 px):** the type scale has no 16 px size, and 17 px would compete with the
  project names. Accepted.

## Mockup updated (same branch)

`projects-overview.html`:
- fixed the waiting line, which rendered the literal "${esc(p.name)}" instead of the project name;
- removed the empty state's New chat button;
- listed Dev's tasks newest first.
