# A full conversation is handed off before OpenCode compacts it

Amends `2026-10-26-auto-handoff.md`. No new control, setting, screen or card.

**Goal.** In auto mode, a conversation that fills up (side chats included) is handed off to a new session before
OpenCode's own automatic compaction runs. The budget (60% of the window) is checked when a turn ends; OpenCode compacts
at about the window minus 15%, between the steps of a turn.

## Decided

- OpenCode's compaction settings stay as they are: `compaction.auto: false` would also remove its recovery when a provider
  refuses a request as too long. Compaction is the last resort. `/compact` is unchanged.
- Agents' background tasks and subagents still compact as before.

## Causes and rules

| Cause | Rule now |
|---|---|
| Side chats have no tmux window, and auto mode needed one | A conversation that is, through its handoffs, a side chat's needs no window. Every other windowless one is still left alone. |
| A new session was never handed off in its first 30 minutes | It is, once it holds half the budget more than at its first step (auto mode). A session that starts near or over budget can't loop. Unreadable first step: the 30 minutes hold. |
| A restart stored the attempt as failed, blocking 30 minutes | An automatic attempt cut by a restart is dropped (no card, no cooldown; the card it replaced comes back). Old records with that reason block nothing. |
| A real failure blocks 30 minutes | Still so, unless the context grew by a sixth of the budget since (auto mode). |
| A turn running at a restart was never seen as busy | A finished step marks it busy. The model windows are read before the first decision. |
| An agent's handoff whose turn ended unheard became a card | OpenCode's stored outcome of the requesting turn (the first end since the request) decides: only a success starts it, whatever later turns did. While that turn still runs, a planned start waits. Unknown outcome: not a success. |
| A long turn reaches the compaction point without ending | From 100% of the budget, and every further 10%, the plugin's note says: finish the step, call `handoff`, end the turn (auto mode only; not to a subagent, routine or trial run). The size is that of the latest finished step, read by the plugin; the budget and mode are cached. The server says from 70% whether the session may hand off, so it is known before the budget is crossed. A new session still held by its 30 minutes gets no note at all, so obeying can't loop. |

An over-budget turn end in auto mode that doesn't hand off logs one line with the reason.

## Libraries considered

None needed: this changes conditions in existing code.

## Test

Unit: `src/server/handoff/engine.compaction.test.mjs`, `scripts/opencode-v2/handoff.test.mjs`.
End to end (real OpenCode and manta-server, scripted model): `scripts/opencode-v2/handoff-before-compaction.e2e.mjs`.
