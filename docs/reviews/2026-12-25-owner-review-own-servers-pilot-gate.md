# Owner review: the pilot gate for own servers (#486)

By @tech-lead, 25 Dec 2026. Read at af897cc4, against the brief in cd3b465c.

```
VERDICT: SIGN OFF
COMMIT: af897cc46a   CORPUS: the job engine with the real placement code and a fake server (below)
UNVERIFIED: a real server; the live box's service
CHANGES: none
NEXT: lead merges and updates the box, then the runbook. Live check: its section 4, step 6
```

**No blocking findings.** An unmarked task can't reach the server at launch, from the queue, as a follow-up or after a restart. A marked one is neither lost nor doubled.

## 1. The switch

| Value | Result |
|---|---|
| Unset | Off |
| `1` | Every suitable task, as before. All earlier tests pass unedited |
| `os486-` | Only marked tasks |
| Empty, `0`, `os4`, capitals, `_`, a space or a line break | Off, said once in the log |
| `true`, `false`, `none` | Taken as a prefix (note 1) |

## 2. Every way in, with `os486-`

I ran the job engine with the real placement code and a fake server that accepts everything. This is a throwaway test, not committed.

| Path | Unmarked task | Marked task |
|---|---|---|
| Launch | Box, server never asked | Server |
| Box full, then a place frees | Box, server never asked | Waits, then the server, one run |
| Restart while a place was being asked for | Box, one start | Server, same run number |
| Follow-up, branch known | By the branch, not the title | Server, same branch |
| Restart before a follow-up was sent | - | Same run number asked again |
| Pause and resume | - | Server, same branch |

- **Box task followed up under a marked title:** stays on the box. Its own branch is unmarked, and the server refuses rounds of a task that ran on the box (read in the code).
- **Tracker tasks:** the server's room no longer counts as free for them.
- **Freestyle:** with it on, an unmarked task makes the same calls as with no server. The local worker's code is untouched and its tests pass.

**Tests:** 306 related tests pass on a clean machine. I removed each of the six parts of the gate in turn; the new tests caught all six.

## 3. Dev's deviation: sound

A waiting task is asked about with its title as written ("os486 first task"), while its record has the branch form. Without the conversion a waiting marked task would not be recognised. It uses the function that makes the real name, so both agree on the first word. The launch decides again from the record, so a difference could only keep a task on the box.

## 4. Dev's two doubts

**A follow-up after a round that recorded no branch.** This needs a round that was cut off without a report.

| Follow-up title | What happens |
|---|---|
| None, or the same | Server, same branch |
| Another `os486` title | Server and same workspace, but a **new branch** from the task's first commit. Earlier commits stay on the first branch |
| Without the word, server lost | On the box, on a new branch |
| Without the word, work may be left on the server | Refused with a reason; the task stays as it was |

Nothing is lost or doubled. The new branch is older than this gate: the branch is named after the latest title when none was recorded. The automatic continuation keeps the title, so it isn't affected. The runbook now says to repeat the title exactly.

**A waiting task and its model.** Dev is right, and it goes further: **naming the model in the handoff is not enough for a waiting task.** The record keeps the named model with the request, but the question to the server reads the launch part, which holds only a message id until the task starts. So no waiting chat task is offered to the server, with `1` as well.

It is not lost: when one of the box's ten places frees, it launches with its model and goes to the server. I saw exactly one run. Naming the model is still needed: without a model the launch stays on the box. For the pilot, start marked tasks when the box has a free place. PR 3 must fix it, or a full box gets no help from the server.

## 5. Runbook

Corrected in this commit:
- the exact value, and how to see that it was refused;
- start only with a free place on the box;
- no other task title or brief starts with the word;
- the title after a cut round;
- a follow-up of a server task goes there without the word, so "stop using the title" alone doesn't stop those;
- a marked task that fell back to the box is repeated as a new task.

Turning it off is unchanged and matches the code.

## Notes, not blocking

1. `true`, `false` or `none` counts as a prefix, so a task titled "false …" would go to the server. My brief allowed it; the runbook sets the exact value.
2. A waiting Claude task is not offered to the server (section 4). For PR 3.
3. A cut round followed up under another title gets a new branch (section 4). For PR 3.
4. A task without a title is marked when its brief starts with the word. In the runbook.

## Ship to main, in this order

1. cd3b465cad: runbook and brief
2. af897cc46a: the gate
3. The commit that adds this file: review, corrected runbook, area log

The two evidence commits below them on this branch are already on main (#2367).
