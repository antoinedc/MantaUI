# Agent conversations: combined design v2 — notes

Mockup: `docs/screens/agents/conversations-combined-v2.html`, a throwaway, self-contained file. v1 (`conversations-combined.html`) and the options file are kept as they were.

**Controls:**
- Moment:
  - talking to Manta
  - new conversation
  - after a handoff
  - no project
  - a follow-up the agent set
  - the agent's Conversations tab
  - the Conversations page
  - the page with nothing ongoing
- Team: 5 or 8 agents.
- Theme.

URL: `?m=…&team=5|8&theme=light|dark`.

## What changed from v1 (the user's review)

1. **No archiving.** It isn't a product concept. Today a conversation's window can be closed (the conversation stays in OpenCode and reopens) and a new one can be started. Nothing new replaces archiving: an agent's sidebar list shows its three newest conversations, so older ones drop into "All N conversations" (its profile tab) without any action from you.
2. **A conversation's project is derived, never stored.** A conversation has no project of its own; only its tasks have one. The label is the project of the newest task the conversation started:
   - Each task record carries its project and the conversation it was started from. This covers `startedFrom: "agent-chat"` tasks and Manta's own handoffs.
   - When its tasks ran in several projects, the label adds "+N", and the tooltip names them all.
   - A conversation that only talked (no task) shows nothing in the sidebar and "No project" on the page and the profile.
   - The header correction chip from v1 is gone. The header shows no project at all; the task cards in the transcript already name theirs.
3. **The composer is the existing one** (`InputArea.tsx` with its `agentChat` flag, `ComposerParts.tsx`, `ModelPicker.tsx`'s split chip, `UsageDial.tsx`, and the `ScheduledTasksCard` in `PanelCards.tsx`), checked on main:
   - the input box, whose placeholder is "Reply, or describe the next task…";
   - Send appears only when there's text, and Stop only while the agent is running;
   - the meta row holds model · effort · fast, the mic, attach, the usage dial, then the resource buttons;
   - there's no trust row.
4. **Nothing new goes in silently.** Every new concept is marked NEW in the mockup and listed below. Things that weren't clearly worth it are dropped.

## The composer, button by button (agent conversation: the agent's home folder, no project)

| Control | Today | v2 | Why |
|---|---|---|---|
| Model picker (model · effort · fast) | shown | **Kept** | Starts on the agent's own model and can be changed for this conversation. |
| Mic | shown (when a Groq key is set) | **Kept** | It's a way of composing. |
| Attach | shown | **Kept** | Uploaded files are readable by the agent; briefing with screenshots and documents is common. |
| Usage dial | shown | **Kept** | Agent conversations spend the same shared quota. |
| ⏰ Schedules | hidden | **Changed: shown only while this conversation has a follow-up**, with its count | The button only lists and cancels. Follow-ups are created by the agent with `schedule_create`, which is blocked only in trials, not in agent conversations, and they fire a prompt into this conversation. Hidden, a follow-up the agent set can't be seen or stopped from here. You won't schedule here yourself; routines exist for that. |
| 🔑 Secrets | hidden | **Hidden** | It adds secrets for this session only. The tasks the conversation starts are other sessions, which get only shared secrets and their own, so a secret added here never reaches them. Shared secrets are in Settings → Secrets. |
| 🪝 Webhooks | hidden | **Changed: same rule as schedules** | It lists and revokes outside events that wake this session. Only the agent can create one (`webhook_create`). Rare, but one that exists must be revocable. |
| Trust toggle | hidden | **Hidden** | `chatAutoAllow` is box-wide. What an agent may do is set by your autonomy settings, and a bypass here would contradict them. |
| Plan chip, hand-off mode | hidden | **Hidden** | The conversation doesn't edit files (its tasks do), and handoffs are automatic. |

Your guess was right for both: nobody schedules or wires a webhook from an agent conversation. They stay hidden unless the agent made one, because otherwise it can't be cancelled.

## NEW concepts (value · rough cost)

| NEW | Value | Cost |
|---|---|---|
| Several conversations per agent, listed under the agent (three newest, "All N conversations", "New conversation"); the Team block merges in | Fixes the hidden conversations. The data exists: every session in the agent's home folder. | ~1.5 days |
| One roll-up status dot per agent (the most urgent of its conversations' existing dots) | A closed agent still shows when it's asking you something. | hours |
| Project label derived from the conversation's tasks, with "+N" | Shows what it's about with no field and no question. | ~0.5 day |
| A continued conversation shown as one entry, with "Earlier part" folded at the top | Avoids a duplicate row after every handoff. It reads the chain the handoff engine already records. | ~1 day |
| A Conversations tab on the agent's profile | Every conversation with the agent; where "All N" lands. | ~0.5 day |
| The Conversations page: a sidebar row under Fleet, **no number** | Every agent conversation in one aligned table: agent · conversation · workspace · status · updated. | ~1.5 days |
| "Ongoing" view on the page, which is the default; "All" shows everything | What you asked for. It combines three existing dot states (working, asking you, done and not yet opened); there's no new state. | hours |
| ⏰ and 🪝 shown in an agent conversation only while one exists | A follow-up or webhook the agent made stays visible and cancellable. | hours |

**Renamed, not new:** "New conversation" replaces "Clear conversation". It's the same action (a fresh session, with the old one kept in OpenCode). The confirm dialog and the "stop the agent first" refusal go, because the old conversation is now listed and nothing is lost. The new one is listed immediately as "New conversation", and the existing auto-rename titles it after the first turn.

**Dropped from v1:**
- archiving and the Archived list;
- setting a conversation's project by hand;
- the number on the Conversations row (Fleet and Needs you already count; a third number was noise);
- search on the page (not asked for; the agent filter covers it);
- the "not listed until the first message" rule.

## Amendment (2026-12-05): "All N conversations" expands in the sidebar

Replaces "older ones drop into 'All N conversations' (its profile tab)" above.

1. **Collapsed (default):** unchanged: the three newest conversations, then "All N conversations" (only when the agent has more than three), then "New conversation".
2. **"All N conversations" no longer opens the profile.** It shows every conversation of that agent inline (same rows, newest first) and the row becomes "Show less".
3. **"Show less"** goes back to the three newest. "New conversation" is the last row in both states.
4. **State:** per agent, in memory only (gone on reload; no setting, nothing stored). Closing and reopening the agent's chevron keeps it.
5. A selected conversation that is hidden when collapsed needs no special handling.
6. The profile's Conversations tab stays where it is, reached from the profile itself; only the sidebar row stops linking to it.
7. **Accessibility:** the toggle is a native button with `aria-expanded` and `aria-controls` pointing at the agent's conversation list.

No other change: no new setting, counter, animation or screen.

## Open decisions

1. **⏰ / 🪝 only while one exists**, or keep them always hidden and show the agent's follow-ups elsewhere, such as Routines. Recommended: only while one exists. It's the smallest fix that leaves nothing uncancellable.
2. **The default view of the Conversations page:** Ongoing (recommended) or All.
3. **For the spec, unverified here:** whether Manta's own handoffs from its conversation count towards the label. They carry `project` and the asking conversation as parent, so I count them; @dev should confirm that every route that starts a task from a conversation records the conversation as the parent.
