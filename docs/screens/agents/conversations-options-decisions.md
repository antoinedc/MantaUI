# Agent conversations: four options — notes

Mockup: `docs/screens/agents/conversations-options.html`. It's a throwaway, self-contained comparison file. Its tokens and row shapes are copied from `profile-v5.html`.

**Controls:**
- Option (A–D)
- Moment (the key states of each option)
- Team (5 or 8 agents, to judge sidebar clutter)
- Theme

URL: `?opt=a|b|c|d&m=<moment>&team=5|8&theme=light|dark`.

**Mock behaviour:**
- Nothing reaches a box.
- Sending a message, starting a conversation, the agent picker, pins, search, filters and the "Start fresh" dialog all change only the page.
- Voice and attachments are disabled, with a tooltip saying they aren't part of this comparison.

## The problem

**Who:** someone who talks to several agents directly, Manta most of all, about several topics at once.

**Need:** get back to a topic conversation with an agent, and start a new one without losing the old.

**What's in the way:** desktop links each agent to one stored conversation. Handoffs and Clear create new sessions that nothing lists. On the user's box, 13 conversations exist and desktop reaches 5 of them. The iPhone lists all of them, but as a raw "manta-agents" project.

**How we'd know it worked:** every conversation in an agent's folder can be reached from the desktop sidebar in two clicks at most.

## Found while reading the code

**The desktop sidebar already lists every agent twice:**
- the **Agents** section (avatar, name, lead tag), which opens the profile;
- the **Team** block at the bottom (status dot, name, age), which opens the one conversation.

A merges the two: the agent row is where you talk to the agent, and the Team block goes. B and C keep the Agents rows as a roster and drop Team. D keeps both, as today. This is the main reason A comes out ahead on clutter.

## Shared across all four (so the comparison is fair)

- **The same existing parts:** `SessionRow` dots (blue pulsing = working, red = asking you, green = done and not yet seen, grey = idle), the `SessionHeader` shape, and the composer.
  - The model picker starts on the agent's own model and can be changed.
- **A handed-off conversation is always ONE entry.** The earlier part is folded at the top of the transcript ("Earlier part · 214 messages · Show summary", with "Open earlier part" inside). This uses the existing "earlier messages summarized" fold from profile v5.
  - In D the fold is the only trace of the handoff.
- **Titles come from the first message** (existing auto-rename). An empty new conversation isn't listed until something is sent, so no "Untitled" rows pile up.
- **Clear becomes "New conversation"** (D: "Start a fresh conversation…"). Nothing is deleted. Archive (A–C) takes a conversation out of the list; it stays on the profile.

## Option notes

### A. List per agent (Slack model): recommended

- **The row:** chevron · avatar · name · roll-up dot.
  - The dot is the most urgent state among that agent's conversations, so a closed agent still shows red when one of them is asking.
  - Clicking the name opens the newest conversation and opens the list. The chevron only opens or closes the list.
- **The list shows at most 3 conversations**, then "All N conversations" (which goes to the profile's Conversations tab), then "New conversation". Only the agent you're in is open by default.
- **Other states:**
  - An agent with no conversations says "No conversations yet".
  - A list that fails to load says so in place, with Retry (moment "List didn't load").
- **The header** gets "New conversation" next to Profile. The ⋯ menu holds Rename, Summarize earlier messages now, and Archive.
- **Native parts:** the chevron is a `<button aria-expanded>`, since each row is two controls and `<details>` can't hold that. The menus are `popover` with implicit anchoring (`position-area`, `position-try-fallbacks`). Guides: `html`, `viewport-aware-dropdowns`, `accordion`.

### B. Inside projects (Linear model)

- **Where conversations go:** into the project they're about, with the agent's badge on the session row. That needs a badge slot in `SessionRow`, which v5 decided against.
  - Conversations about no project go into a "General" group.
  - Each project gets a "Talk to an agent…" row with an agent picker (popover).
- **The Agents rows** become a roster that opens profiles.
- **Flaw found:** most of the user's real Manta topics aren't about one project, so they all land in General, which recreates the problem under another name.
- It also reverses the v5 decision "a global chat: no project chip", which agent-chat-tasks was built on.

### C. One hub (ChatGPT model)

- **The hub:** a "Conversations" nav row under Fleet opens one list.
  - The list has agent filter chips with counts, a title search, groups for Today and Earlier this week, and a pin on each row.
  - "New conversation" asks which agent first.
- **The sidebar** keeps "Pinned and active": what you pinned, plus whatever is running or asking you.
- **Strength:** the best for many conversations.
- **Weakness:** everyday use takes one more click, and it's a new page to build and keep. Its search and filter could be added later to A's profile tab instead.

### D. One conversation per agent, kept

- **What changes:** the Team row follows the newest session, through handoffs and fresh starts. Clear becomes "Start a fresh conversation…" with a native `<dialog>` confirmation.
  - Older conversations are on the profile, newest first, with the current one tagged.
- **The tab can't be called "History":** the profile already has a History tab, which lists changes to the agent. In the mockup it's called "Conversations".
- **Mobile cost:** the iPhone would have to drop to one entry per agent to match, which takes away what it shows today.

## Recommendation

**A, with D's rule that clicking an agent opens its newest conversation.** C's search and filters can come later, on the profile's Conversations tab, if lists grow long. Revisit B only if most agent chats turn out to be about one project.

## Open decisions for the user

1. **Pick an option.** Recommended: A.
2. **In A, how many conversations show inline.** Recommended: 3. Alternatives: 5, or "only those from the last 7 days".
3. **In A, the "Team" block at the bottom of the sidebar goes and the Agents rows take over.** Recommended: yes. Without this, A adds a third place per agent.
4. **Archive (out of the list, kept on the profile) vs. Delete.** Recommended: Archive only. Conversations are cheap to keep, and the agent's memory doesn't depend on them.

## Not decided here (for the spec)

- How the server tells which sessions are parts of one conversation: the handoff record, or the same title in the same agent folder.
- Whether the Architect's tasks (sessions in its folder) ever appear in its list. Today it has no conversation, and the mockup keeps it that way.
