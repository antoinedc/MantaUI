# Owner review: question look-ups use the cached list

```
VERDICT: SIGN OFF
COMMIT: 318a3226 (branch question-lookups-use-the-cached-e898ad5e), merges cleanly with main 61d1aab7
CORPUS: 300 generated cards, main's module against the branch over 300 mixed changes: identical answers
UNVERIFIED: the effect on the live box; no copy of the real question file was reachable from this checkout
CHANGES: none
NEXT: lead merges, then the live check below
```

## Checked
| Point | Result |
|---|---|
| Stale answers | Two runs of 150 changes each (dismiss, answer, a second process-like writer, the file replaced by hand): every read matched the file, and open lists and facts matched main's module. Reads stay in the same lock as writes, and a write drops the cached copy even when it fails |
| Broken file | Not JSON, wrong shape, a folder in its place, permission removed: all fail, also after a good read. A missing file is empty |
| Shared list | `read` and `listOpen` return deep copies; `listFacts` returns new sets. The list and its records are frozen in production; the same comparison passes with the whole tree frozen. Writes still parse their own copy, and no caller of the strict lists used them as a private copy |
| Speed, 932 KB, 60 look-ups | One list: 196-249 ms to 2.7 ms (6.6 ms first). Seven lists at once: 1,519-1,756 ms to 17-19 ms |
| Tests | 156 of 156 in the module, including the permission test Dev could not run as root; 293 of 293 in 13 related files. Dropping the permission check or the strict failure turns tests red |

## Permission check: keep
It costs about 2 microseconds and keeps the old behaviour. The case itself is rare, so it would not have been required.

## Notes, no action
- No test fails if a write stops dropping the cached copy: each write makes a new file, which the cache notices by itself. The drop is a second safeguard.
- The full check's first-run setup timeouts are in files that don't load this module; not repeated here.

## Live check after the update
`asks:list` in the `[latency] rpc` lines over 30 min with OpenCode fast (event-pump p50 under 100 ms): median under 1 s, no call over 5 s. If not, the next suspect is the unlimited session and last-turn reads (spec).
