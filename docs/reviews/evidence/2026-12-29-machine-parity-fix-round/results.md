# Fix round: a workspace on a stand-in own server keeps no secret file when it expires, rests or is removed (29 Dec 2026)

Made-up values only, in an isolated state folder. Step 3's setup (own server: a systemd container joined as a user's server, on one
throwaway VM, `dev-mantaui-fix-…`, deleted), with `tail.mjs.txt`. The verbs are the server's own `manta-workspace`; the model is scripted.
Each task had its two files (one shared, one project secret) before the step.

| Step, mid-round | Files left | Workspace |
|---|---|---|
| restart of the worker's service (the task goes on) | 2 (kept) | running |
| expiry (limit passed, then `expire`) | 0 | resting |
| `rest` | 0 | resting |
| `remove` | 0 | removed |
