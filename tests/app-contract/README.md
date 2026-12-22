# App contract suite (v3 unit U15)

The proof that **users notice nothing** when manta-server is split into a coordinator and workers (spec
`docs/proposals/2026-12-14-manta-coordinator-workers-v3.md` §8, §13): everything the desktop app, the iOS app and the agents'
Manta tools use from the server is inventoried from their code, and a replayable suite recorded from today's server must pass,
unchanged, against the new stack (U7, U9, U11, U14).

## Files

| File | What |
|---|---|
| `inventory.mjs` / `inventory.json` | Every surface (rpc channel, http route, /events kind and stream sub, /pty message) the three consumers use, built from their code; `case` or `notCovered` for each; request/response schemas folded in from `schemas.json` |
| `notcovered.mjs` | The stated reason for each surface without a case |
| `cases/*.mjs`, `cases/index.mjs` | The cases, grouped by area, in run order |
| `fixture/build.mjs`, `fixture/seed.mjs` | The deterministic fixture: git repos, AI-CLI stand-ins, files (build); chats, tool calls, a question, schedule, routine, webhook, secret, page, widget, outbox file (seed, through the server's own API) |
| `lib/harness.mjs`, `lib/preload.mjs` | A sandboxed stack of today's server for recording |
| `record.mjs` | Boots the stack, seeds, runs every case, writes `recordings/<case>.json` and `schemas.json` |
| `run.mjs` | Replays the cases against any server and fails on any difference |
| `inventory.check.mjs`, `lib.check.mjs` | Server-free tests: the inventory equals the code; the suite's own machinery |

## Record and run

Heavy: record and replay boot tmux, opencode and the server. Run them on Freestyle only:

```sh
FSRUN_OUT=<dir> ~/.local/bin/fs-run.sh mantaui <worktree> \
  'ln -s /root/repo/node_modules node_modules; node tests/app-contract/record.mjs && node tests/app-contract/run.mjs --local' dev-manta-base
```

* `record.mjs [--only <area|case,…>] [--keep] [--verbose]` — a full record needs a full run (cases depend on earlier cases); `--only`
  is for fix loops and merges into what is there.
* `run.mjs --local [--only …]` — boot a sandbox of this checkout's server, seed, replay. Used to prove stability (3 runs in a row).
* `run.mjs --base-url <url> --token <boxToken> [--only …] [--root <dir>]` — replay against any running server **that already holds
  the fixture** and runs opencode on the scripted model (`scripts/opencode-v2/mock-anthropic.mjs` through `lib/model.mjs`). The
  fixture's folders are found from the server itself (`alpha` and `beta` project folders); `--root` is the directory that holds
  `home/` when the layout differs. U14 runs this against the coordinator on a migrated copy.
* `node --import ./scripts/testSandbox.mjs --test tests/app-contract/*.check.mjs` — no server needed.

Exit 0 = the contract holds; exit 1 = per case, per step, the difference (`recorded:` vs `actual:`).

**Safety.** Every process runs with a throwaway `HOME`, `MANTA_STATE_HOME`, tmux socket and XDG dirs under one temp root; the server
refuses to start (`lib/preload.mjs`) if its home or state dir is outside it, and talks to the sandbox opencode, never `:4096`/`:8787`.
The model is the scripted mock (no provider is contacted); `MANTA_GATEWAY_BASE` points at a closed port; the box's public address is
a fixed `.invalid` name. After a run `assertRealStateUntouched` compares the real `~/.manta` identity/secret/webhook stores before
and after.

## How a case compares

A case is one function run in record and replay mode alike; its calls are collected as steps. Each step has a mode:

* `exact` (default) — the normalised response must equal the recording (status, named headers, body).
* `schema` — the raw response must satisfy the schema inferred from the recording: every field that was there must still be there with
  its type; extra fields are allowed. For responses that depend on the machine (model catalogue, clocks).
* `status` — only the HTTP status and whether the body is an error.
* `events` — an `/events` stream reduced to: the **order** of the frames the apps' state machines are order-sensitive about
  (`runningSet → stream/running → toolStarted → toolOutput → toolEnded → questions → flush → turnComplete`), the **set** of frame
  kinds seen (all recorded kinds must still arrive; new ones are allowed), the set of raw opencode event types, and each payload's
  schema.

Cases also assert meaning (`ctx.expect`): the transcript has the tool part, the streamed text arrives, a revoked token is refused.
A case that claims a surface must have exercised it (a claimed event frame must have arrived), checked at record and at replay.

## Normalisation rules (`lib/normalize.mjs`)

A volatile **value** is replaced by a typed placeholder; a **field** is never deleted.

| Rule | Replaced by |
|---|---|
| the sandbox root path (and its realpath) | `<ROOT>` |
| loopback ports | `127.0.0.1:<port>` |
| the fixture's box token / box id | `<box_token>` / `<box_id>` |
| prefixed ids (`ses_ msg_ prt_ frm_ evt_ per_ call_ toolu_ itm_ job_ …`), uuids, 32-hex tokens | `<kind:n>`, numbered by first appearance in the case (so the same id keeps the same placeholder); fixture chats by name, `<ses:alpha/Chat one>` |
| webhook secrets `whsec_…` | `<whsec>` |
| 8 / 10-hex ids under a key that names an id (`id`, `jobId`, `runId`, …) | `<id8:n>` / `<id10:n>` |
| ISO timestamps; epoch-ms numbers; numbers under time-named keys (`…At`, `created`, `since`, …) | `<iso>` / `<ts>` |
| durations (`idleMs`, `elapsedMs`, …) | `<dur>` |
| the machine's hostname | `<host>` |

A case may additionally mark response paths `volatile` (value replaced, field kept) or `unordered` (array sorted before comparing).

## Coverage

`inventory.json` is the coverage table: each surface lists its consumers (`desktop` / `ios` / `tools`), where the consumer uses it, the
case that exercises it or the reason it has none. `inventory.check.mjs` fails when the code and the file disagree, when a surface has
neither, and when fewer than 90 % of the app-used surfaces have a case. Summary at the time of recording: see the end of this file.

### Not reachable from any client (so not in the contract)

* **Pausing a job.** `pauseJob` is called only by the box's own usage stopper and, in v3, the migration; no `/rpc` channel or route
  exposes it. The job cases record start, list, progress, stop, delete, and `delegate:resume` against a job that is not paused (its
  refusal). The paused → resume path is U12/U14's own acceptance (a job paused at the switch continues as a continuation round).
* **A PTY's scrollback.** Today a PTY has no recovery: a reconnect gets a fresh shell in the same directory. That is what is recorded
  (spec §13.2 item 1); the daemon's replay-on-reattach is new behaviour with its own PTY tests.

### Gaps and their reasons

Listed per surface in `notcovered.mjs` (network to third parties, a paid provider, a subscription seat, the self-update, a flow that
needs a model failure on demand).

## Coverage at the time of recording

416 surfaces in the inventory (desktop 348, iOS 218, tools 55; some are used by several): 264 `/rpc` channels, 81 HTTP routes,
65 `/events` kinds and stream subs, 6 `/pty` surfaces. 383 have a case (258/264 rpc, 78/81 http, 41/65 events, 6/6 pty); 330 of the
363 surfaces the desktop or iOS app use (91 %). 36 cases, 502 recorded steps. The 33 surfaces without a case each carry their reason in
`notcovered.mjs` (network to a third party, a paid provider, a subscription seat, the self-update, events that need a provider failure).

Depth differs by case: the chat, job, terminal, routine, schedule, webhook, secret, page, widget, file, tracker and tool cases drive a
real flow and assert its meaning; the long tail of settings channels (`cases/channels.mjs`) is recorded with arguments the box refuses
or that change nothing, so it pins that the channel exists, checks its arguments and answers in the same shape/class, not what a
successful call does.

Two findings from recording, left as they are (this unit changes no product code): `send_file` from a project chat the request
tracker has enrolled is refused ("Couldn't verify this file/page call": the tool part carries `filePath` next to `path`), so no
`agentFile` frame can be produced — the refusal is what is recorded; and `stream/commandExecuted` was not produced for a slash command
run through `opencode:run-command` in the sandbox.
