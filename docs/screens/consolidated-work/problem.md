# Talking to Manta and tracking agent work: the problem

Status: design exploration, 2026-12-10. Mockup: `docs/screens/consolidated-work/mockup.html` (3 proposals). Options weighed and the
recommendation: `decisions.md` in this folder. No production code.

## In one line

The founder thinks in **pieces of work** ("fix the menu refresh", "mock up the map filters"); the app shows **chat windows**, and every
background job and opened routine run adds one more window that nothing ever removes.

## Who and what they need

**Who:** the founder, running about 15 projects through Manta. They mostly talk to Manta in one conversation per project (Envie: one
"lead dispatch" chat holds everything) and let Manta hand work to Dev, the Designer, the reviewer and others. They rarely or never talk to
an agent directly.

**Jobs to be done**

1. **Start something new in a project** without first hunting for a chat to clear.
2. **See what is moving right now**, and who is on it, in one glance (today's Fleet title, first paragraph and "Working now" line do this well).
3. **See what got done**: what was asked, the conclusion, how long it took, and the link (PR, deploy). The full chat one click away.
4. **Add something** to a project, or to one specific piece of work inside it.
5. **Step in only when needed**: a decision or question waiting on them.

**How we'd know it worked:** Envie shows a handful of rows instead of 28; starting new work is one action with nothing to clear; a finished
piece of work answers "what, result, how long, link" without opening a chat; nobody clears a conversation by hand any more.

## What is in the way (evidence, box state on 2026-12-10)

| Observation | Why it happens (from the code) | Effect on the founder |
|---|---|---|
| 121 open conversations in the sidebar over 15 projects; 598 sessions on the box | A sidebar row is a tmux window. Each background job gets its own window, and "the window + worktree are never removed by the sweeper, only by an explicit delete" (`docs/repo-notes/tool-delegate.md`) | Finished work never leaves; the list only grows |
| Envie: 28 rows, 2 of them the founder's ("Envie — recovered chat", "Envie lead dispatch"); 26 are finished jobs named like `needs-build-menu-robots-txt-4xx`, `review-11-google-address-identit` | A job's window is named after its branch slug. The product's own rule says a slug "must never be shown", but the window name is what the sidebar draws | The rows are unreadable and say nothing about outcome |
| Manta workspace: 38 rows, five called just "Manta", plus "Dev", "SEO", "Tech Lead", "Outbound", "Product Designer" | Each agent has its own conversations (sidebar agent rows, a Conversations page); clearing makes another "Manta" | Places to chat the founder doesn't use, and duplicates |
| "Routine · Daily ronda pulse" twice in ronda; "Routine · Tenanture daily prod quality" twice in Leasebot | Opening a routine run materialises a window for it | Scheduled work shows up as stray chats |
| Placeholder titles: "I'm ready to generate thread titles.", "New session", "session" | Auto-rename failed or ran on an empty first turn | More unreadable rows |
| To start fresh the founder clears an old chat (Manta, or a project chat) | There is no "new thing in this project" action that doesn't also leave the old one sitting there | Work history is lost or buried; habit of clearing |
| Status lives in four places: Needs you, Fleet, Routines, sidebar dots; plus request tracking (box only) and Work items (tracker) | Each feature added its own surface | No single answer to "what's in progress, what's done" |
| Fleet: title and first paragraph are good; the second paragraph is too technical; Work items counts only seem to grow; More details unused | The second paragraph is the request-outcome paragraph (`fleet-layout-and-chat-cleanup` §4); Work items counts every open tracker item | Noise next to the useful lines |

**The root cause:** the product already records the right unit. Request tracking (automatic since 2026-12-04) turns every human ask into a
request with a title, the answer, the work done for it (which agent, started, ended), the code versions and the agents' reports. But that
unit is only drawn as one paragraph in Fleet. The sidebar draws windows, and windows are created by jobs and runs, not by the founder.

## What must not get worse

- Sending, steering and stopping in a chat; Manta's handoffs; one-click access to the full conversation.
- Needs you as the one place for decisions (it works and its number is trusted).
- The Fleet title, first paragraph and "Working now" line.
- Nothing is deleted: leaving the sidebar is not deleting. History stays searchable (⌘F) and reachable from the outcome card.

## Outside practice (cited in `decisions.md`)

- Claude Code's agent view: one screen, grouped by state, needs-you first; finished, failed and stopped work stays visible in a Completed group.
- Codex (ChatGPT app): "start a separate chat for each distinct outcome"; archive a chat when the work is done (manual; per project in bulk).
- GitHub Copilot agents: stop, then archive a session by hand; every commit links back to its session log.
- Linear: closed items archive on their own after a quiet period, with no manual archive at all; they stay searchable and restorable.

Nobody does "finished work leaves the list on its own, and leaves a readable outcome behind" for agent conversations today; Linear does it
for issues. That is the gap these proposals fill.
