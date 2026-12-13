# Background messages — wire contract (`info.origin`)

Pinned for the desktop (built) and the iPhone (follows). Box code: `src/server/promptOriginWire.mjs`, applied in `opencode.mjs` (`listMessages`, `getMessage`).
Design: `proposals.html` (A, then B). Behaviour is display only: no model call, nothing about delivery changes.

## The field

Every message a client reads through `opencode:messages` (the transcript) and `opencode:message` (a single message, the live splice) is the same
`{info, parts, view?}` as before. A **user** message whose sender the box recorded as a program, not a person, carries one more key in `info`:

```json
{ "info": { "id": "msg_…", "role": "user", "origin": { "kind": "schedule", "ref": "1a2b3c4d" } }, "parts": [ … ] }
```

| Part | Type | Meaning |
|---|---|---|
| `info.origin.kind` | string | Who sent it. One of `schedule`, `webhook`, `peer`, `plugin`, `tracker`, `routine`, `job`. **Clients must ignore a kind they do not know** (render the message as a person's). |
| `info.origin.ref` | string, optional | Which one of that sender's things: the schedule job id (`schedule`), the hook id (`webhook`), the sending session's id (`peer`), the capability job id (`plugin`), the tracker item id (`tracker`), the routine id (`routine`, a routine moved into this chat). Absent when the box did not record one. At most 200 characters. |

`kind` values the six labels use: `schedule` and `routine` → "Scheduled check", `webhook` → "Webhook", `peer` → "Message from another chat", `plugin` → "Plugin",
`tracker` → "Tracker question". `job` is the opening prompt of a background task's own session; it is not a background message of a chat and is drawn as before.
The label for each kind, and the "Task result" card, are the client's.

## When the field is absent (the client draws today's rendering)

- a person's own message (recorded origin `user`), including a slash command the person ran;
- a message whose sender was not known (`unknown`), a message from before the box began recording, and one past the 90-day retention;
- every assistant message;
- an **older box**: it never sends `origin`. A client must treat "no `origin` anywhere in the transcript" and "no `origin` on this message" the same way.
  There is no capability flag: absence is the whole signal, and it is safe (the message is drawn as typed text, exactly as before this change).
- a store that cannot answer (the box logs it and sends the transcript without the field).

A newer box talking to an older app is harmless: the old app ignores the extra key.

## What is NOT in the contract

- No name or label of the sender. A client resolves a readable name itself from what it already lists (schedules, hooks, windows) or from the message
  text, and falls back to the kind label alone (a deleted schedule is just "Scheduled check").
- No "did not reach the chat" record (a separate, later item).
- Task results are unchanged: a finished background task is still an assistant message with a `background-result` part.
- Which assistant message answers which background message is not sent: it is the messages after it, up to the next user message (the same rule as topics).
