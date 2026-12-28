# Owner review: pace of the conversation archive's mover (#93 PR 2), 2026-12-28

```
VERDICT: CHANGES (may not merge)
COMMIT: f1a98988   EVIDENCE: docs/reviews/2026-12-28-history-mover-pace/ (script, results/)
STATE: interim. Large-conversation run complete; normal pace, control, no-index and whole-backlog runs still to be filled in.
```

## Findings

1. **Blocking: as built, the mover moves nothing, on any box.** The real server reads the project chats from the wrong object
   (`src/server/index.mjs:7168`: `topicsEngine.live.threads` does not exist; the list is on `topicsEngine.live.live`). Every pass ends with
   `pass skipped: couldn't read what may move: projectChats: topicsEngine.live.threads is not a function`. It fails safe: no data at risk.
   The tests pass a stand-in for that fact, so they can't see it. Everything below was measured with that one call corrected **on the test machine only**.
2. **Blocking: large conversations freeze OpenCode for seconds, by day.** They may go whenever nothing runs at that moment.
   Longest single delete 14.9 s (22,908 messages); 6.4 s (11,670); 6.1 s (2,022); 3.3 s (3,011); 3.2 s (5,441); 2.6 s (4,588).
3. **Blocking: "nothing runs" is asked once per tree.** A tree of 168 conversations took over 6 minutes. Work that starts meanwhile is not noticed:
   with 8 chats started after the third of 41 deletes, the rest went on, and one delete held the chats up for 2.4 s.
4. **Over the brief's limit: five deletes of small conversations took over 2 s** (2.2, 2.4, 2.6, 3.4, 6.7 s), all inside trees that also hold a large one.
   Cause not established.
5. **The size check of a very large tree can time out** (25 s limit, 60,029 messages: twice; 9,059 messages: once). It went through on a later pass, once the disk cache held it.

## How it was measured

Real mover inside the real manta-server, real OpenCode 2.6.7, synthetic history (26,642 conversations, 1,161,694 messages, 15.1 GB; counts, sizes and ages only).
Each program capped at 1,000 disk reads a second: on this box four readers at once each still see 1.2 ms a read, so the limit is per reader.

**Different from the 24 Dec test:** message ids begin with the time, as OpenCode's do (they were random), so large deletes come out faster than then.

## Large conversations, results so far

| | Result |
|---|---|
| Nothing running, 8 trees, 419 conversations | all moved in 21 min; longest wait for an answer 14.8 s |
| Work starts while a tree of 41 is under way | tree finished anyway; longest wait 2.4 s |
| Night, 8 chats running | 5 of 7 trees moved, then stopped, as designed; longest wait 1.8 s |
| Day, 8 chats running | 0 large deletes in 2 min, as designed |

Waits of 1 to 4 s also occur before the mover starts, so waits outside a delete are not attributed to it until the control run is read.
