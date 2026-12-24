# Owner review: request tracking in long chats (#294), round 2 (2026-12-24)

```
VERDICT: SIGN OFF
COMMIT: 79918f73f1 (code: 152fddc4ed), also merged into main 8423b3be41
CORPUS: evidence/request-cap-2026-12-24/gate-real-store.md (on the fix branch), run by the lead; its script and counts read here
UNVERIFIED: the real model's answers on the backlog (no model was called)
```

## Round-1 findings

| # | Finding | State | Evidence |
|---|---|---|---|
| 1 | A retried message could overwrite a newer one | Fixed | `engine.mjs` `extraction`: a retry with no accepted answer asks the question built for this pass, and saves it. Gate: 0 overwrites on 6 seeds (round 1: 1 to 4 a run). Undoing the fix turns the new test red |
| 2 | Answers asked before their message was read | Fixed | `attribute`: an answer with no saved list waits for the oldest unread message in the window. Gate: 0 early on 6 seeds (round 1: 217 to 282). Undoing it turns two tests red |
| 3 | 0.1 to 0.4 s block at every step of a long chat | Fixed | One pause per answer. 1,524 idle passes: median 5 ms, 99th percentile 30 ms, worst 109 ms. Removing the pause turns the new test red |

Can an answer wait for ever? Only if a message is given up but not recorded as read. That needs the "no request" write to fail. The live store has 0 such messages.

## The two open questions

Measured with `evidence/request-cap-2026-12-24/pass-block-timed-model.mjs` on a fresh copy of the live store, load average 14 to 18. "Control" is the same clock with no tracking work.

| Model | Pass | Median | 99th percentile | Worst | Control, worst |
|---|---|---|---|---|---|
| answers in 30 ms | idle, 1,524 passes | 5 ms | 30 ms | 109 ms | 33 ms |
| answers in 30 ms | first catch-up | | | 123 ms | |
| answers instantly | first catch-up | | | 1,521 ms | |
| 43% of message questions fail | idle, messages waiting for a retry, 1,440 passes | 35 ms | 211 ms | 370 ms | 284 ms |

- **78 ms outlier: accept.** 3 of 1,524 idle passes went over 50 ms, in different chats, on a loaded box. No chat repeats it.
- **0.9 to 1.4 s first pass: test artifact, confirmed.** With a model that takes 30 ms it drops to 123 ms at worst. No real-model check needed.

## Not blocking

1. **Messages waiting for a retry are not covered by the pause.** The pause sits between answers, not between messages. With 8 to 11 messages waiting, each step blocks 35 to 130 ms, 16 of 1,440 passes over 200 ms. It lasts until they are read or given up (about 8 minutes), mostly during the one catch-up after the update. Fix when next in this file: the same one-line pause between messages (#620).
2. `pass-block-real-store.md` says "raw output below" and the block is empty. The table above replaces it.

## Checked

- Every changed line of `engine.mjs` and `store.mjs`; the four new tests, by undoing each fix.
- `attribution.test.mjs`: unchanged, green.
- Gate: 220 small-chat questions differ from main, all "only later requests or clarifications left out"; 0 unexplained.
- Scope: no new control, no schema change; #586 to #588 untouched.
- Merged into current main: no conflict. Full check on a Freestyle VM: typecheck and `npm test` exit 0; server tests 14,959 passed, 0 failed, 16 not run. main has since gained #2260, which leaves request tracking alone; still no conflict.

## Live check after deploy (lead)

On the busiest chats: unread messages in the last 50 reach 0 within about 15 minutes, no chat shows "Tracking is partial" because of its size, and a new message in the 229-request chat gets a request or "no request".
No server stall over 200 ms that lines up with request tracking once that catch-up is over. If one does, do the one-line fix above.
