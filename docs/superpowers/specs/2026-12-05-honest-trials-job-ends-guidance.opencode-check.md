# Part B build check: does the pinned OpenCode list a still-running background shell?

Settles the `[NEEDS CLARIFICATION]` in §7 of `2026-12-05-honest-trials-job-ends-guidance.md`. Run 2026-12-05.

## Answers

| Question | Answer |
|---|---|
| Version tested | **opencode v2.0.30**, the pin (`scripts/opencode-v2/version.mjs`, `package.json` `@opencode/client`, staged by `scripts/release/pack.mjs`). Fetched with `fetch-binary.mjs` (integrity-checked). |
| Does `GET /api/shell?location[directory]=<folder>` list a shell the model started in the background? | **Yes.** It is listed as `status:"running"` with its command, cwd, pid, start time and `metadata.sessionID` (the starting session). |
| Is it still listed after the session goes idle? | **Yes.** Listed at the moment the session went idle (no turn in flight; `GET /api/session/active` empty) and on every poll for the next 370 s, until the command exited. |
| Does the listing survive an idle period of a few minutes? | **Yes.** Tested with a 360 s command: listed at 7 s, 70 s, 130 s, 190 s, 250 s, 310 s, gone at the 370 s poll. |
| What does the list return once the command exits? | It **drops the command** (`data: []`). Matches the API text "Exited commands are not included". |
| Can the exit still be read? | **Yes, by id.** `GET /api/shell/{id}?location[directory]=…` → `status:"exited"`, `exit:<code>`, `time.completed`. `…/output` still returns the output. |

## Method

- Real `opencode serve` v2.0.30 in the repo's throwaway sandbox (`scripts/opencode-v2/sandbox.mjs`: own HOME/XDG dirs, free port, random password) on a Freestyle VM (`dev-mantaui-run-*`, one per run, deleted by `fs-run.sh`). The live box's opencode was not touched.
- No credentials: the model is the repo's scripted Anthropic stand-in (`mock-anthropic.mjs`, `decideFn`), which answers the model's request with a `shell` tool call. Everything under test (the `shell` tool and its `background` flag, the shell registry, `/api/shell`, idle) is the real binary.
- The pinned binary's own `GET /openapi.json` documents the routes: `shell.list` (`GET /api/shell`: "List currently running shell commands for a location. Exited commands are not included."), `shell.get`, `shell.output`, `shell.create`. The model's `shell` tool takes `background: true` ("Run the command in the background and return immediately… You will be notified when it completes").
- Probe: `2026-12-05-honest-trials-job-ends-guidance.opencode-check.probe.mjs` (committed beside this note; run `LONG_S=360 node <probe>` on a VM). Raw HTTP with Basic auth, as MantaUI's server does.
- Scenarios, all through a model turn (`POST /api/session/{id}/prompt`), each ending with the turn finishing (`idle:succeeded`):
  - **LONG**: `shell {command:"sleep 360; echo long-finished", background:true}` in session S1 (folder `repo`).
  - **SHORT**: `echo short-start; sleep 4; echo short-end; exit 3`, background, same session.
  - **SUB**: background command with `workdir` = `repo/sub`.
  - **OTHER**: background `sleep 150` in session S2 in a different folder (`other`).

## Calls and responses (trimmed; `<repo>` = the session folder)

Right after the LONG turn went idle (`GET /api/session/active` → `[]`; newest message `{"type":"idle","outcome":"succeeded"}`):

```
GET /api/shell?location[directory]=<repo>
→ 200 {"location":{"directory":"<repo>"},"data":[{"id":"sh_245935b9f001gmnVKUIO7XxMYt","status":"running",
        "command":"sleep 360; echo long-finished","cwd":"<repo>","shell":"/usr/bin/bash","file":".../shell/<hash>/sh_….out",
        "pid":2323,"metadata":{"sessionID":"ses_dba6ca88dffefmoHLx5Iqfhrr7"},"time":{"started":1796463614879}}]}
GET /api/shell?location[directory]=<other>      → 200 {"data":[]}     (other folder: nothing)
```

Idle poll of `GET /api/shell?location[directory]=<repo>` (session idle, `active=[]` throughout; the shorter SUB command, 150 s, drops out as expected):

```
 +10s  ["7XxMYt:running","YYQV7D:running"]
 +70s  ["7XxMYt:running","YYQV7D:running"]
+130s  ["7XxMYt:running","YYQV7D:running"]
+170s  ["7XxMYt:running"]                    (SUB exited at 150 s)
+190s … +310s  ["7XxMYt:running"]
+370s  []                                    (LONG exited at 360 s)  → "gone from list at 370 s (command slept 360 s)"
```

After exit (LONG, and SHORT after 4 s):

```
GET /api/shell?location[directory]=<repo>                → 200 {"data":[]}
GET /api/shell/sh_245935ddb001kXcrKB5bwQMCez?location[directory]=<repo>      (SHORT, `exit 3`)
→ 200 {"data":{"id":"sh_2459…","status":"exited","command":"echo short-start; sleep 4; echo short-end; exit 3",
        "pid":2327,"exit":3,"metadata":{"sessionID":"ses_dba6ca88…"},"time":{"started":1796463615451,"completed":1796463619462}}}
GET /api/shell/sh_2459…/output?location[directory]=<repo>&cursor=0
→ 200 {"data":{"output":"short-start\nshort-end\n","cursor":22,"size":22,"truncated":false}}
GET /api/shell/sh_245935b9f…?location[directory]=<repo>   (LONG)  → 200 … "status":"exited","exit":0,"time":{…,"completed":1796463974911}
```

Scoping:

```
SUB (workdir=<repo>/sub):  GET /api/shell?location[directory]=<repo>      → listed, "cwd":"<repo>/sub"
                           GET /api/shell?location[directory]=<repo>/sub → 200 []      (location is the session folder, not the command's cwd)
OTHER (session in <other>): listed under <other> only; <repo> list shows only S1's two commands
Shell entry of S2:          "metadata":{"sessionID":"<S2 id>"}
```

## Other facts seen

- **An exiting background shell wakes the session.** After each command exited, the session got a `synthetic` message and ran another (short) turn (`…,"idle","assistant","synthetic","idle",…`), as the tool text promises ("you will be notified when it completes"). So a job's child session can start a new turn after the job already settled on its first idle.
- The list is **per folder, not per session**: two sessions in the same folder see each other's shells. The entry's `metadata.sessionID` says which session started it. That field is set by the model's `shell` tool; the API does not guarantee it for shells made by `POST /api/shell` directly.
- Only OpenCode's own shells are listed; `nohup … &` / `setsid` is not (not tested here; it follows from the registry design, still an accepted limit in the spec).
- Not tested: a restart of opencode with a command running, a session deleted with a command running, a real model (the tool call and its arguments are the same wire shape).
- The VM run takes ~7 minutes end to end; the whole probe is reproducible with the command above.

## What it means for Part B

**Works as specced (B-1), with three small adjustments for the build:**

1. Read the list when the job's raw outcome is known, with `location[directory]` = the job's **execution directory** (the worktree for a delegate job; the child's own reported directory), exactly as the spec says. No fallback to the liveness tracker's running-tool set is needed.
2. **Filter the entries by `metadata.sessionID`** being the job's child session (or one of its subagents), so another session working in the same folder doesn't produce a false "still running". Treat an entry without `metadata.sessionID` as unattributed: either skip it or show it only when no other session of that folder is active (a decision for the spec; I'd skip it).
3. Report `time.started` as "started N min ago"; the first line of `command` as the label. To tell "it exited quickly after the job ended" from "still running" no further call is needed: the fact is a snapshot at job end.

One consequence the spec doesn't mention: because the child session is woken again when the background command exits, the box may see a second turn on a job that already ended. The spec's "still running" fact stays correct (it is true at job end), but the build should make sure that late turn doesn't reopen or double-report the job (the existing exactly-one-result rule). Worth a test.
