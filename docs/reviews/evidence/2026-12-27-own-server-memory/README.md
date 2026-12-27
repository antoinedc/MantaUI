# The VM case of the fix "tasks can't use up a user's server's memory"

Design: `../../2026-12-27-fix-design-own-server-memory.md`.

**Status: run on 27 Dec 2026, everything passed with the change.** The memory cases held, and so did the update during a task,
the user's program growing, the reboot and the removal (29 s, nothing left). In the steady-climb case the base ran the server
down to 0.00 GB available; with the change it never went below 1.01 GB. Two tasks at once were not tested, and the outage
itself was not reproduced. The base's 191 s of silence in case c was the test machine pausing, not memory.

From the box:

```
docs/reviews/evidence/2026-12-27-own-server-memory/run.sh <worktree> <out dir>          # everything
docs/reviews/evidence/2026-12-27-own-server-memory/run.sh <worktree> <out dir> cases    # or: checks, e2e
```

| Part | Must show |
|---|---|
| `cases` | `change/change.txt` ends `RESULT change: all held`: polls at most 40 s apart, `readings` within 5 s, the service within 1 s and never restarted, each kill naming `/mantaworkspaces.slice`, worker and OpenCode kept (a, b), the next command works. `base/base.txt` is what to set beside it; it is expected to fail |
| `checks` | `checks/checks.txt` ends `all passed` twice: the update sets the limit with a task running and the task goes on; the limit follows the user's service within 30 s; after a reboot the limit is there before the task starts; after removal nothing is left, nor anything in `/run/systemd/system.control` |
| `e2e` | `e2e.txt`: `RESULT main: all passed` and `RESULT reboot: all passed`, no `FAIL`, `LEFT` or `NEVER` |

Every second of each case is in `<label>-<case>.csv` (available memory, the service's answer time, `readings`' time).

In `cases` and `checks` the stand-in box runs on the server under test, so a server that stalls also stalls the box. The
box's processes are kept from being killed (`oom_score_adj -900`), not from being slowed.
