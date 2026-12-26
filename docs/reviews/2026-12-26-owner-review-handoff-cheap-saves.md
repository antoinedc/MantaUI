# Owner review: cheap handoff saves (26 December 2026)

Spec: `docs/superpowers/specs/2026-12-26-handoff-cheap-saves.md` · Branch `handoffs-cheap-saves-finished-re`

```
VERDICT: SIGN OFF (no blocking finding)
COMMIT: 1828b8f2a6 (base 8d268c8c; merges into main 1290c04d cleanly)
CORPUS: private copy of the box's real file, 741 records and 741 links, all equal
UNVERIFIED: a real power cut; the live time of a press
NEXT: lead merges, updates the box, runs the live check below
```

## What I ran

| Check | Result |
|---|---|
| Branch merged with current main: typecheck, lint, full test run (VM) | Pass: 7,721 app tests, 16,921 others, 0 failed |
| Handoff suites, old store and new store (VM) | 1,085 pass, 0 skipped |
| Going back to `8d268c8c` (VM, with that commit supplied) | Ran and passed |
| Benchmark, 18.5 MB made-up store, 3 runs | One save blocks 1 ms median, 7 ms longest (before: 128 / 155). Ready to committed 26 to 38 ms (before: 2,507) |
| Random kill test of the store (mine): 5 seeds x 150,000 saves, about 22,000 kills or power cuts each, with failing disks | 0 lost, mixed or altered records. Adding prunes: only already-pruned records differ (finding 1) |
| Real server and real OpenCode, made-up 18.5 MB file (VM) | Taken over, shrunk, killed, restarted: 740 of 740 records and all 8 checked links intact |
| A press killed at fence, create, prepare, send, commit (same server) | Each committed after restart, exactly one message in the new chat |
| Same state on the previous version, then forward | All 22 links kept, presses work there; forward again 740 of 740 records back |

### Real file (counts and sizes only; copy deleted)

| | |
|---|---|
| Before | 22.0 MB, 741 records (383 committed, 294 ready, 45 cancelled, 13 failed, 6 dismissed) |
| Records, links and other sections compared with the previous version's own load | 0 differ, apart from the dropped send copies |
| Cards, threads and summaries, old engine against new | 0 differ |
| First save | Blocks 243 ms once; then 741 files in 3.5 s, in the background |
| Later saves | Block 12.6 ms median, 19.8 ms longest; main file 319 KB |
| Previous version on the new file | Links, successors and modes equal; the 741 finished records not shown |

## The questions asked

1. **The one rule holds.** By reading and by the kill tests: a record leaves the main file only after its file and folder are flushed; files get only bytes from a landed save; a record changed meanwhile is carried whole.
2. **Saves did not move.** The engine change is the injected snapshot and the removal of the confirmed send's text, before an existing save. No save was added, removed or reordered.
3. **The deviation is right and complete.** A restart takes up `requested`, `generating`, `starting`, and `ready` with writing pending. All four stay in the main file, as do unconsumed continuations. My spec missed the last `ready` case.
4. **Shrink timing is harmless.** The main file is only read at start, and the next save is already small. No extra save. Until then, going back would even show every suggestion.
5. **The skipped test doesn't matter.** The main GitHub check fetches full history (`ci.yml`, `fetch-depth: 0`) and `8d268c8c` is on main, so it should run there. It is skipped on VM runs, which ship no git history; I ran it there by supplying the commit.

## Findings, none blocking

1. **A pruned record can come back after a kill, and a later power cut can take it away again.** Only records already removed by retention; the next prune removes them. Accept.
2. **Going back can miss one more thing than the spec says.** The previous version finds shell results that arrived while the server was down through recent finished handoffs, which it no longer sees. Affected: a background command started in a chat before its handoff, finishing during the restart. Avoid by going back when no such command runs. No code change.
3. **During takeover, a save that lands while files are being written makes them all be written again.** It settles at the first quiet moment (3.5 s here; no save happened in a 90 s sample of the live file). Never slower than today. Accept.
4. **`session-churn.mjs` seeds ids that are too short to be filed**, so with seeded handoffs it measures the old full-size save. My spec wrongly said it is taken over. Pass: use `hof_` + 20 characters in its seed, next time someone touches it.

## Around the box update

**Before.** Copy `~/.manta/handoffs.json` to a private place outside any repository (about 22 MB, private text, mode 0600). The copy is a safety net, not part of going back.

**After.**
1. Start the server; no `[handoff] couldn't write` or `skipped the record file` line in its log.
2. `~/.manta/handoff-records/` holds about as many files as there were finished records (741 today).
3. After the next handoff action, `handoffs.json` is under 1 MB (about 320 KB expected). Still large before that is normal.
4. An old continued chat still shows as one conversation; an old suggestion is still there.
5. One timed press in a test chat: link, arrivals, stop check and committed well under 0.2 s each. Then restart during a second press: it finishes, one message in the new chat.

**Going back.** Install the previous version the usual way. Leave `handoffs.json` and `handoff-records/` where they are: links and unfinished handoffs work; filed suggestions and history are hidden until the box moves forward again. **Do not put the backup back** unless `handoffs.json` itself is damaged: links and handoffs made since the copy would be lost. Delete the backup after about a week without trouble.
