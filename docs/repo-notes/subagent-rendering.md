# Subagent rendering in the transcript

Read this on demand: task tool card, child sessions, subagent frames. Moved out of the root AGENTS.md with the text unchanged.

## Subagent rendering (read-only, Phase 1)

When the parent agent invokes the `task` tool, opencode spawns a CHILD
session and runs the subagent inside it. On OpenCode V2 the child's events
arrive on the **same single global `/api/event` stream** as the parent's, with
the child's `sessionID`; the box interprets them (`session.created{parentID}` →
a `childSession` frame published under the PARENT, `session.tool.progress` on a
task tool → `subagent`/`subagent.child` frames) and the renderer keeps routing
by the child-id allowlist below. The `{info, parts}` transcript shape in the
wire block below is what `opencode:messages` still returns — built server-side
from V2's timeline (`mapTimeline` in `src/shared/opencodeV2.mjs`, spec K2) —
so the transcript-derived child-id discovery below is unchanged. Phase 1 renders the subagent
inline (collapsed by default, expand for full child transcript) without
spawning a tmux window for it. Phase 2 ("Open as session") is the open
work bullet at the bottom — promotes the child into its own chat-mode
window.

**Wire shape — verified live + against OpenAPI** (`/doc` endpoint, opencode
v2):

```js
// Parent's task tool part:
{ type: "tool", tool: "task", callID: "toolu_…", state: {
    status: "pending" | "running" | "completed" | "error",
    title: "Find skill loading code",        // opencode-generated
    input: { description, prompt, subagent_type },
    output: "I now have…",                    // present when completed
    metadata: {
      parentSessionId: "ses_parent",          // ourselves
      sessionId:       "ses_child",           // ← child id, present from
                                              //   first metadata write
      model: { providerID, modelID },
      truncated: false,
    },
    time: { start, end },                     // end set on completion
} }
```

**Child id discovery — two converging sources:**
1. `collectChildSessionIds(messages)` walks the transcript for
   `state.metadata.sessionId` on every task part. Used to seed the
   `childSessionIds` allowlist on initial fetch AND every refetch.
2. The `childSession` frame (from V2 `session.created{parentID}`) is published
   by the box under the PARENT's session id, so it passes the filter below and
   adds the new child id to the allowlist (covers the brief window before the
   parent's task part is stamped). The old registration-before-filter trap
   (a raw `session.created` carrying the CHILD's id) is gone with raw-event
   consumption.

**The sessionID filter** (in the `useSseBus.ts` frame handler) is 3-state, not
2-state:
- `ev.sessionId === sessionId` → main session frame, normal handling.
- `ev.sessionId ∈ childSessionIds` → CHILD frame, routed to `handleChildFrame`
  (re-fetches the child's transcript when its card is expanded; updates
  `liveChildStatus`; triggers a parent refetch so the task part's
  `state.status` flips).
- otherwise → dropped.

**State pattern matches the "live-event preferred" rule** from the rest of
ChatPanel:
- `childSessionIds: Ref<Set<string>>` — allowlist consulted by the SSE
  handler; a ref so the closure reads current value without resubscribing.
- `childMessages: Map<childId, OpencodeMessage[]>` — lazily fetched on
  first expand; refetched (300ms debounce) on subsequent SSE traffic
  while expanded; ALSO refetched on re-expand when the child is still
  running (the cached snapshot would otherwise be stale until the next
  live event hits the now-expanded card).
- `liveChildStatus: Map<childId, "running"|"idle">` — overrides the
  parent's stale `state.status` snapshot for the header badge.
- `expandedTasks: Set<childId>` + `expandedTasksRef` mirror — the SSE
  handler gates per-child refetches on whether the card is expanded
  (closed cards don't burn fetch traffic).

**TaskContext** (provided by ChatPanel around the scroll container) is
how `TaskBody` reads this state without breaking the existing
MessageRow/AssistantPart/ToolCall/ToolBody memo chain. **Don't pass the
context value as a prop** — `taskContextValue` is memoized for keystroke
stability; provider value identity is what matters.

**Sidebar `·N` indicator for chat-mode subagents** flows through a new
`setChatSubagents(sessionId, count)` store action (mirrors
`setChatRunning` / `setChatAttention`). ChatPanel pushes
`countRunningSubagents(messages, liveChildStatus)` via a 1-effect
derivation. The store no-ops when the count is unchanged (perf:
ChatPanel re-derives on every message update, which is many per second
during streaming). The TUI poller's regex can't see chat-mode panes
(holder pane runs `sleep infinity`), so this is the **sole** update
path for the chat-window `·N` count.

**Helpers** (all pure + tested in `chatUtils.ts`):
- `extractSubagentInfo(part)` — returns `SubagentInfo | null`. Null when
  not a task part OR when `state.metadata.sessionId` isn't stamped yet
  (the pre-stamp window). Brittle on the wire format — if a test on this
  fails, opencode changed the task tool's metadata shape.
- `collectChildSessionIds(messages)` — for seeding the allowlist.
- `countRunningSubagents(messages, liveStatus)` — for the sidebar count.
  Live `idle` overrides transcript `running` (covers the stale-snapshot
  case); live `running` overrides transcript `completed` (covers the
  refetch-race case); missing live falls back to transcript.
- `summarizeChildSession(childMessages)` — `{toolCount, lastToolName,
  tokens}` for the collapsed header.

**What is NOT handled in Phase 1:**
- Nested subagents (sub-subagents) render recursively today because
  `TaskBody` re-enters the same `ToolBody` switch, but the second-level
  collapsed header is visually identical to the first — could become
  confusing on deep trees. No depth limit imposed.
- Permission/question requests originating in a child session are NOT
  surfaced in the parent's `PermissionCard` / `QuestionCard`. They reach
  the renderer (we no longer drop them via the filter), but the existing
  cards key on the parent's sessionId. Future: tag with "from subagent: X".
- "Open as session" — see the open-work bullet at the bottom.

