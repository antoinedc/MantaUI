# Plan: any task can run on any place (2026-12-29)

By @tech-lead, on main `517fbad5`, from reading the code; nothing here was run. "Machine" = a Freestyle sandbox or a workspace on the user's own server.

**Rule.** Every task may go to a machine. It stays on the box only for a fact about that task: the lead said so (`onBox`), its project isn't listed, its folder holds work in no commit, it has no git commit to start from, its model can't be reached from outside, or it said it needs the box.
**Question for the user:** we read "move around" as "placeable anywhere, and able to continue elsewhere between rounds". Moving a task while it runs is not designed here.

## What the code says today

- Follow-ups already move both ways (`roundToMachine`, `roundToBox` in `delegate.mjs`): same branch, plus a summary of the conversation. What blocks them: with the box full, the round is queued before a machine is asked, and `machineRoom` answers "no" to every queued round. On own servers, `room()` also hits the `continues` condition.
- The model login is one fixed Claude host per coordinator (`edge.mjs`, `freestyle.mjs`) and one fixed upstream on own servers (`login-proxy.mjs`).
- A routine's memory is already in its opening text and its schedule stays on the box. Its rules (file edits denied) travel, and the secrets routes are open to a run whose rules allow them. Only the `routine_report` route is missing.

## Steps

Parallel: 1, 2 and 3. Then 2b after 2, 4 after 1 and 2, 5 after 3 and 4. Each step owns its files. One exception: `placement.mjs` and its test, where a step deletes only its own line, in its last commit.
Tests: `npm run test:file -- <files>` while building; once at the end, on a VM, `npm run typecheck && npm run test:server`.

### 1. Follow-ups don't wait for the box (M)
- **Files:** `src/server/delegate.mjs`, `delegateQueue.test.mjs`, `delegateRemote.test.mjs`; the `continues` line.
- **Change:** `machineRoom` answers for a queued round as for a new task (`branchForMachine` first, then `room`). `startQueuedJob` with `machineOnly` lets that round past the full-box check holding no slot (`noSlot`, as launches do) and calls `roundToMachine`. If that returns null, the record goes back to its place in the queue.
- **Must not change:** a round with uncommitted files, running commands or `onBox` stays; one message makes one round; order in the queue for box-only work.
- **Tests:** the two files above, `src/coordinator/runs/{placement,remoteJobs,recovery}.test.mjs`. Cases: box full and machine free; machine refuses; stop while placing; restart while placing; own server only.
- **Live check:** with the box full, follow up a finished box task: it starts on a machine, on the same branch, and knows the earlier rounds.

### 2. One login mechanism for every provider, Freestyle (M/L)
- **Files:** new `src/server/modelRoute.mjs` and test; `src/server/workers.mjs`; `src/coordinator/machines/{edge,freestyle,machines}.mjs`; `src/coordinator/runs/remoteJobs.mjs`; `src/coordinator/workers/packs.mjs`; `src/worker/engine.mjs`; the model line.
- **Change:** `loginFor` returns a *route* instead of `{ token }`: `{ domain, path, headers, config }`.
  - `headers` holds every secret: the key, and the value of **every** configured header. They go only to the edge rule.
  - `config` is the user's provider block cut to an allowlist: package, name, base URL, model definitions without headers. The key is a placeholder. It travels in the pack as the engine's config file, so the secret scan covers it. The engine waits until it lists the model, as `knowsAgent` does for agents.
  - A small table gives path and auth header per provider package: OpenAI-compatible, OpenAI, Anthropic, Google. A task has one model and no subagents, so one exact path is enough.
  - The rule is made per run. On wake or renewal the machine's one login rule is replaced whole, so a follow-up may change provider. `renew` compares the whole route; `redact` hides every header value.
  - `loginCheck` becomes one empty call to the run's own path; 401 or 403 means no machine. This replaces `PROVIDERS`, `OPENCODE_GO` and `modelEnv`.
- **ChatGPT plan** is one more row (two headers, plus the plain-HTTP setting in `config`). Its proof and its placeholder login in the image belong to #440. **If the proof fails:** leave that row out; those tasks stay on the box and nothing else here changes.
- **Can't work, by fact:** a base URL that is private, loopback or not https; a key inside the URL; providers that sign each request or trade the key for short tokens (Bedrock, Vertex, Copilot); a package outside the table. Each is one logged reason and the task runs on the box.
- **Must not change:** Claude's rule and start time; the box's own config; no key in the pack, records, logs or errors.
- **Tests:** `src/coordinator/machines/*.test.mjs`, `src/coordinator/runs/remoteJobs.test.mjs`, `src/coordinator/workers/packs.test.mjs`, `src/worker/engine.test.mjs`, `src/server/workers.test.mjs`. Cases: a secret in a custom header; two providers side by side; a provider change between rounds.
- **Check first:** the credential list returns API keys (it does return sign-in tokens), and the engine reloads a config file that arrives after its start. If it doesn't reload, write the file before the engine starts.
- **Live check:** one task per configured provider with a tool call and a follow-up; then search disk, process memory and logs for the key.

### 2b. The same on own servers (M)
- **Files:** `scripts/worker/server/{login-proxy,workspace}.mjs` and tests; `src/coordinator/machines/ownServer.mjs`; `src/coordinator/runs/ownPlugin.mjs`.
- **Change:** the proxy's per-workspace file holds the route's upstream, path and headers instead of a token. The engine's base URL points at the proxy. A server on an older release says it doesn't know this, and takes Claude only until it updates itself.
- **Must not change:** upstreams come only from the box, https and public only; one workspace's placeholder never opens another's route.
- **Tests:** `scripts/worker/server/{login-proxy,workspace}.test.mjs`, `src/coordinator/machines/ownServer.test.mjs`, `src/coordinator/runs/ownPlugin.test.mjs`. **Live check:** as step 2, on a stand-in server.

### 3. Routines (M)
- **Files:** `src/coordinator/workers/tools.mjs` and tests; `src/server/routines.mjs` and test; `src/server/index.mjs`; `docs/opencode-plugins-v2/manta/tools/routines.ts`; the routine line.
- **Change:** open `POST /api/routines/report` to machines (session from the run, as for every route). Other routine routes stay refused.
- **A routine has no lead to say `onBox`,** so the agent's tools carry it: `routine_create` / `routine_update` take `onBox`, as a handoff does, and `routine_report` takes `needsBox` with a reason. Such a report is not shown as a result: the routine is marked `onBox` and the run is done once more on the box. A machine run's opening text says: if something you need exists only on the box, report `needsBox`, never "nothing found". Nothing is added to a screen.
- **Main risk:** a false "all clear" from a routine that reads files only the box has. Before release the lead marks this box's known ones.
- **Must not change:** memory, roll-up, findings cards, the 30-minute limit, schedules.
- **Tests:** `src/server/routines.test.mjs`, `src/coordinator/workers/{tools,toolParity}.test.mjs`. **Live check:** one edit routine files its report and memory from a machine; one that needs a box file comes back once and stays.
- Read-only routines have no worktree: they move with step 4.

### 4. Tasks without a worktree, and generic jobs (M)
- **Files:** `src/server/delegate.mjs`; `agentDefinition` in `src/server/workers.mjs`; the worktree line and the `agent-*` test.
- **Change:** a task that works in the project folder may go when `git status` there is empty, untracked files included; it starts from the folder's commit. Otherwise it stays: a reviewer must see the file the chat just wrote. If a machine turns a later round down, it returns to the folder, not to a new worktree.
- Generic jobs go when `agents` is "all". They have no rules of their own, and none goes to a machine without rules: there they get the standard worktree rules plus the user's "Never" list. The engine's built-in agent needs no definition.
- **Tests:** `src/server/{delegateRemote,delegateQueue,workers}.test.mjs`, `placement.test.mjs`. **Live check:** a read-only agent and a generic job on a machine; the same agent stays with an uncommitted file in the folder.

### 5. The Architect (S)
- **Files:** `src/coordinator/workers/tools.mjs`, `toolParity.test.mjs`; the Architect line.
- **Change:** open its read, propose and trial routes, which already check that the caller is a live Architect task. Its trials still run on the box. Started outside a project it has no commit, so it stays by that fact.
- Last, because it is rare and has no shell. Security review: a machine writes its own conversation, so check what a forged proposal could change without the user.

## A task that turns out to need the box

Before: the lead's `onBox`. During: the task commits, ends blocked and says why; the lead continues it with `onBox`, which already brings it back. If the box is full at that moment, the lead gets an error and retries. No text matching on prompts.

## Own servers against Freestyle

Same `unsuitable()` for both. Differences that stay: no project list and no money limit (the user's own hardware); no root step, Docker or private network inside the walls (other people's programs run there). Excluded projects stay excluded from Freestyle by its list.

## Touches other work

"Same instructions on machines" owns the pack's instructions; step 2 adds one file to the pack and changes nothing else in it.

## Libraries considered

| Need | Chosen | Considered | Why not |
|---|---|---|---|
| Keys outside the machine | Freestyle's header rules; our proxy on own servers | A gateway such as LiteLLM | Another service holding every key, for what one rule does |
| Provider definition | OpenCode's own provider block | Our own format | A second format to keep in step |
| Conversation on the move | Today's summary | Importing the engine's records | Unproven; the branch and summary already work |

Freestyle's rules match a method and an exact path, take several headers and can be replaced in place ([outbound TLS](https://www.freestyle.sh/docs/vms/network/tls-outbound.md), read 2026-12-29).

## For the user

1. The question on "move around", above.
2. Step 2 stores each provider's API key, encrypted, in Freestyle's rule while that machine exists, up to 7 days when paused. Unlike the Claude login, such a key doesn't expire by itself. Recommended: yes. The alternative is own servers only for those providers.
