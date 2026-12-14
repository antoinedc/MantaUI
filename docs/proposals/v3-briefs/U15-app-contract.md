# U15 — App contract suite (Wave 0)

Branch: `v3/u15-app-contract` from `origin/main`. Estimate: 3 agent-days. Depends on: nothing (today's server). Runs in parallel with U1, U2, U13. You build nothing else in v3; you only record and check today's behaviour.

## Goal

Manta's server is being split into a coordinator and a worker daemon, and tmux is being removed (proposal: `git show fad4f636:docs/proposals/2026-12-14-manta-coordinator-workers-v3.md`, §8 and §13). The user's requirement is that **users notice nothing**: the desktop app, the iOS app and the agents' Manta tools keep working with no update. This unit produces the proof: an **inventory of every server surface those clients use**, and a **replayable contract suite recorded from today's server** that must later pass, unchanged, against the new coordinator (U11, U14).

## Consumers to inventory

1. **Desktop app**: `src/renderer/`, `src/preload/`, `src/main/`, the shared wire types in `src/shared/api.ts` and the transport in `src/shared/transport.mjs`: every `/rpc` channel, every `/events` event type, `/pty` messages, `/pair`, `/api/version`, uploads/downloads/peek/media.
2. **iOS app**: `mobile/native/MantaUI/` (Swift): every endpoint, `/rpc` channel, `/events` type and `/pty` message it uses.
3. **Agents' Manta tools**: the opencode custom tools that call the server's `/api/*` routes (`docs/opencode-tools/*.ts` in the repo; the installed copies live in `~/.config/opencode/tools/`, read-only) and the Manta MCP/plugin routes under `/api/agents/*`, `/api/delegate*`, `/api/routines*`, `/api/schedule`, `/api/secrets*`, `/api/widgets`, `/api/media`, `/api/peers`, `/api/box-read`, `/hook/`, `/pages/`, etc. (see `src/server/index.mjs` and `src/server/rpc.mjs`).

## Files to create (you own only these)

`tests/app-contract/`:

| File | What |
|---|---|
| `inventory.json` | One entry per surface: `{ id, surface: "rpc"\|"http"\|"event"\|"pty"\|"sse", name (channel / method+route / event type / message type), consumers: ["desktop","ios","tools"], refs: [file:line in the consumer], requestSchema, responseSchema, case: <case id> \| null, notCovered?: <reason> }`. Every surface used by a consumer appears; one with no case must say why (e.g. "needs a paid model call", "iOS-only push path"). |
| `inventory.mjs` | The script that builds the inventory from the code (grep/AST over the three consumers) so it can be re-run; output diffed against `inventory.json` in a test so a new channel added later without a case fails the suite. |
| `fixture/` | A seeded state directory for a sandboxed server: 2 projects with git repos, chats with history (incl. tool calls and a question), a finished and a paused background job, a routine, a schedule/follow-up, tracker items, a webhook, a secret (fake), a page and a widget. Built by `fixture/build.mjs`, deterministic. |
| `record.mjs` | Starts today's server on the fixture in a sandbox (`scripts/testSandbox.mjs` style: a throwaway HOME; tmux and a mocked model via `scripts/opencode-v2/mock-anthropic.mjs`, never a real provider), runs every case, and writes `recordings/<case>.json` (request, normalised response, ordered event sequence). Normalise volatile fields (ids, timestamps, durations, ports, tokens) with a documented rule list, never by deleting whole fields. |
| `cases/*.mjs` | Cases grouped by area: pairing and version; project list/sidebar/topology; chat read, send prompt, live stream, answer question, abort; search; background jobs (start, progress, pause, continue, stop, result); tracker; routines; schedules/follow-ups; terminals (`/pty` open, write, resize, reconnect, launcher modes); uploads/downloads/peek/media/pages/widgets; agent tools' `/api/*` calls; push/notify (recorded at the server boundary only). |
| `run.mjs` | `node tests/app-contract/run.mjs --base-url <url> --token <boxToken> [--only <area>]`: replays every case against any running server and checks responses and event sequences against the recordings and schemas (shape and semantics; ordering of events where the app depends on it). Exit code non-zero on any mismatch, with a readable diff. |
| `README.md` | How to record, how to run against the new coordinator, the normalisation rules, and the coverage table (surfaces × consumers: covered / not covered + reason). |

## Out of scope

Changing any server, app or tool code (if a surface is untestable without a code change, list it as not covered with the reason). Testing visual UI (the visual suites exist). Real model calls, real push delivery, real Freestyle. New dependencies (`ajv` and `ws` exist).

## Acceptance tests

1. `inventory.mjs` re-run equals `inventory.json`; every `/rpc` channel declared in `src/shared/api.ts` and every surface found in the Swift app and the tools is present.
2. Coverage: every surface used by the desktop or iOS app has a case or a stated reason; target ≥ 90 % of app-used surfaces with cases, and all of: pairing, chat read/send/stream/answer, job lifecycle, terminal, tracker, routines, schedules, search.
3. `record.mjs` then `run.mjs` against today's server on the fixture passes 3 times in a row (no flakes); a deliberate shape change in one response (local, uncommitted) makes `run.mjs` fail with a clear diff (show it in your report).
4. Running it never touches the real `~/.manta` (assert the sandbox HOME, as `scripts/testSandbox.mjs` does).

Runs: recording needs tmux, a server and opencode with the mock model: Freestyle only: `FSRUN_OUT=<dir> ~/.local/bin/fs-run.sh mantaui <worktree> '[ -d node_modules ] || npm ci; apt-get install -y tmux >/dev/null 2>&1 || true; node tests/app-contract/record.mjs && node tests/app-contract/run.mjs --local && mkdir -p out && cp -r tests/app-contract/recordings out/' dev-manta-base`, then commit the recordings it brings back. Fix loops: targeted cases only (`--only`). Full `npm test` once at the end on Freestyle.

## Who reviews

@tech-lead at R1: the inventory against the apps' code.

## Rules for every v3 unit

- **Repo**: MantaUI (`/home/dev/projects/better-ui`, npm, Node 24). Create your own worktree and branch from `origin/main`. Commit on that branch and push it. **No pull request, never merge, never force-push, never touch another checkout.**
- **Read first**: the repo's `AGENTS.md` (in particular the transport, mobile/web client and test-sandbox sections) and the proposal §8, §13 at commit `fad4f636`.
- **Heavy work never runs on this box** (no full test suite, no full typecheck, no build, no docker, no server runs): only on Freestyle via `~/.local/bin/fs-run.sh mantaui <your-worktree> '<cmd>' dev-manta-base`, in the Shell tool's background mode. If the `dev-manta-base` snapshot is missing, say so; don't create or delete snapshots.
- **Fix loops run targeted tests only**; the full check once at the end, again only if code changed after it.
- **No new dependencies; no user-facing control, screen or workflow step.**
- **Don't change the spec or the product.** If something is wrong or ambiguous, write the question and your proposed answer in your report and carry on with the rest.
- **Report**: branch and head sha; files; each acceptance test with the command and its result line; what you didn't do and why; open questions.
