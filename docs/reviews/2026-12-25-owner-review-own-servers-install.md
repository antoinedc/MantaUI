# Owner review: a project's packages install on an own server (#486) (2026-12-25)

```
VERDICT: SIGN OFF (approve with notes)
COMMIT: e5e6035613 (fix d4a715a99f), on design 5c7acbb082; main is still 89a44ac9
CORPUS: evidence/own-servers-install-2026-12-25/result-after.txt (read; same bun command and same rows as the design's own run)
UNVERIFIED: bun inside the server's walls; the pilot server's build tools
CHANGES: none
NEXT: lead merges after 1.6.0, then the five pilot steps of the design
```

**Ran here on e5e6035613:** the 360 tests of the brief (358 pass, 0 fail, 2 skipped); typecheck passes.

| Looked at | Result |
|---|---|
| Agent text exactly once | Real coordinator process over a simulated server: submitted twice, then again after the process was killed: one text, stored and offered |
| Follow-up in a kept workspace | Same run: no text, no mark, no result line, same workspace |
| Unsaved-files warning | Same run with a file left: the warning stays first, the install line follows. With files left and no note, nothing is added, so the box's own warning stands |
| Older server without `failed` | Same run: nothing changes |
| One npm, pnpm or yarn lock file | Same command as before, no extra git call |
| bun can't be fetched | Preparation exits 1 after 70 s (limit 600 s): recorded as failed. At a task's start the failure is noted and the task goes on |

Nine changes broken in turn: seven caught by the tests, two not (notes 2 and 3).

## Notes (none blocks)

1. Several lock files, the newest two in one commit: the order runs over all of them, so an older third one can win. My brief was unclear. Smallest fix: `last.length ? last : listed`.
2. No test covers `--no-merges`.
3. No test covers reading the run's row again after the server answered; it keeps a limit changed meanwhile.
4. On a shallow clone the old order applies (seen: this repo gives bun). The failure is now told.
5. A follow-up that gets a new workspace because its old one was given up has no agent text of its own. An automatic continuation carries the result's line instead.
