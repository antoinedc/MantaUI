# secrets tool

Read this on demand: secrets.mjs, secret_* tools, ~/.manta-secrets. Moved out of the root AGENTS.md with the text unchanged.

## Secrets — MantaUI-native AI tool (`src/server/secrets.mjs`)

The fifth **MantaUI-native opencode tool**: a secure key→value store so the user can
hand a secret (a GitHub PAT, an API key…) to a working agent WITHOUT the value
ever entering the AI transcript. Same "MantaUI tools" pattern as schedule/serve-page/
peers/notify. Key facts:

- **THE INVARIANT: the store NEVER returns a value to the agent.** A secret
  leaks the instant its value lands in the agent's context (a tool result, a
  command the agent types, or command OUTPUT it reads). So `secret_list` returns
  NAMES + hints only, and `secret_provide` MATERIALIZES the value to a 0600 file
  on the box and returns ONLY the path. The agent uses it by reference —
  `git push https://x-access-token:$(cat <path>)@github.com/…` — so the value is
  substituted by the shell at run time and never printed. There is deliberately
  **no `secret_get` and no `secret_set` tool**: storing is a HUMAN action via the
  UI (else the value would route through the transcript).
- **Three namespaces.** `shared` (every session) + `project` + `session` (one
  opencode `sessionID`). Precedence by name: session > project > shared
  (`visibleSecrets` / `resolveSecret`, pure, tested).
- **Which project** is decided on the box from the session (`src/server/secretAccess.mjs`,
  through the agents engine's `projectScope`), never from what a caller claims. A new
  project secret is filed under the registry slug (`registered: true`), shown by its
  workspace's name. Older entries are filed under a workspace name: still readable in
  that workspace's windows, and by a
  project's chats only when a workspace that exists now (live or stored) has exactly the name,
  capitals included, and is linked to the project, and no other workspace, workspace folder or
  project folder, in any capitals (removed projects too; one with no folder kept makes every
  name uncertain), claims it. A folder's name alone is never enough: such an entry stays stored and listed in
  Settings. Saving a name again in the project retires only those certain entries. Among certain ones of one name, the workspace
  with a window in the chat's folder comes first (for the card too, so it shows what the agent gets), then the latest change.
  Background tasks get the entries of the workspace they run in, plus their project's when
  that workspace is the project's or `manta-agents`, or (no project) it was saved there. `secret_share`
  in a project's chat finds only that project's project secrets.
  Entries filed under `manta-agents` (it takes no new ones) go only to work of no project: a project's chat or task is
  told to have the secret saved again, the stored entry stays, and the server removes their written files at start.
- **Handed-off tasks** (a specialist's background task in its own worktree, with a shell, not the Architect, not read-only,
  no explicit tool grants; record field `secretTools`, set in `delegate.mjs`) have `secret_list`/`secret_provide` and are judged
  by their record, not by the workspace they run in: shared entries, their conversation's own, and their project's
  (`taskProject`, `agents.mjs`) that are certainly its own. No certain project = shared only. A project secret is written to
  `sessions/<child session>/.project/<key>`, so the command rules below need no new allow. Copies go on delete/change/share
  and, once the task stops running, at server start and hourly (`sweepTaskCopies`).
- **On a machine** (sandbox or own server) the same tools and limits. Values travel only on
  `GET /worker/v1/runs/:job/:attempt/secrets[?key=]` (`gateway.mjs`): the run's own machine, an encrypted link, asked of the
  server at that moment (`machineFiles`), stored nowhere, logged as a count. The worker (`src/worker/secrets.mjs`) writes them
  at the same paths under its own home, in a folder in memory (`manta-worker.service`): the shared ones before the first
  turn, a project's before `secret_provide` answers; all deleted before the round's result is sent. A secrets call from a
  machine writes no file on the box. A worker too old to receive the files (no `secrets` in its
  `hello`, `knows.mjs`) has `secret_provide` refused with that reason (`tools.mjs`): it is never handed a path.
- **Global opencode tool**, `docs/opencode-tools/secrets.ts`, **COPIED** (not
  symlinked — same `@opencode-ai/plugin` gotcha) to
  `~/.config/opencode/tools/secrets.ts`, **plus the shared `manta-auth.ts` module
  it imports** (`→ ~/.config/opencode/tools/manta-auth.ts`). Two exports → `secret_list`,
  `secret_provide`. The by-reference rule is one bullet of `docs/opencode-tools/GUIDANCE.md` (## Hard boundaries for Manta tools); the rest is in the `secret_*` descriptions. **Install/update =
  `systemctl --user restart opencode-serve`.**
- **Thin registrar** — `fetch`es manta-server (no SSH hop). `secret_list` GETs
  `/api/secrets?sessionID=`; `secret_provide` POSTs `/api/secrets/provide
  {key, sessionID}` → `{path, key, hint}`.
- **Server-owned + durable.** Store `~/.manta/secrets.json` (atomic write,
  chmod 0600). Materialized value files under `~/.manta-secrets/` (dir 0700, files
  0600): shared → `<key>`, session → `sessions/<sessionID>/<key>`,
  project → `projects/<slug or workspace name>/<key>`. `deleteSecret`
  also removes the materialized file so a deleted secret can't be re-read off
  disk.
- **Specialists' background tasks may USE a handed secret, nothing else under `~/.manta-secrets`.**
  `jobRules` (`src/server/autonomy.mjs`, last match wins) opens, for bash and for OpenCode's per-folder
  `external_directory` check, the shared files and the task's OWN session folder
  (`sessions/<child session id>/`, so the child id is minted BEFORE its rules, also on resume). Still denied:
  other sessions' folders, other projects' files (for a task WITHOUT `secretTools` its own project's are allowed one by one, as `secretAccess.taskFiles` lists them at launch and resume; one saved mid-run waits for the next resume; a handed-off task gets copies instead, above, and no `projects/` file is opened to it), `..` / `//` / `./` detours, any write (edit/write tools and shell
  redirects / `rm` / `mv` / `cp` / `tee`…), and every file tool — a `read` would put the value in the transcript, so
  use `$(cat <path>)`. Those allows sit BEFORE the other protected / merge / kind denies, so a command that also
  touches `~/.manta/secrets.json`, `auth.json`, a merge or an Ask-level action still ends on a deny. Command-text
  matching is best effort (`cat <own> <other>` in ONE command is allowed). `matchKinds` evaluates the same rules, so
  a task that used its secret is not reported as touching "Manta settings or credentials". Probe:
  `scripts/opencode-v2/autonomy-rules.e2e.mjs`.
- **UI card**: `SecretsCard` in `ChatPanel.tsx` (pinned card above the composer,
  modeled on `ScheduledTasksCard` → renders desktop AND mobile, no mobile-CSS
  edits). Opened by the `🔑 secrets` button in `SessionToolbar` (desktop) or the
  `Secrets` item in the mobile `⋯` sheet (`SessionScreen.tsx` → `manta-open-secrets`
  window CustomEvent). The card has an add/edit form (key + value [type=password]
  + scope + hint) and a metadata-only list (the value is cleared from component
  state on save and never re-displayed). Refetch-driven (open + 10s poll).
- **Transport: `secrets:*` channels** (mirror schedule's). Desktop reaches the
  server store over direct HTTPS (`<serverUrl>/api/secrets`,
  `src/main/secrets.ts`); mobile is in-process (`src/server/rpc.mjs` →
  `secrets.mjs`). `window.api.secretsList/secretsSet/secretsDelete` wired across
  all 6 sites. **list returns metadata only**; the value travels renderer → box
  on set and never comes back.
- **Where the files live on a Linux box with the lock** (`src/server/secretsMove.mjs`): in `.manta-<user>` beside the
  home (`/home/.manta-<user>`, `/.manta-root` for root), with a link at each old path (`~/.manta-secrets`,
  `~/.manta/secrets.json` and the like). On other boxes they stay in the home.
- **Migration**: `scripts/migrate-secrets.mjs` consolidates secrets scattered in
  credential files (gh `hosts.yml`, `~/.aws/credentials`, `~/.netrc`,
  `~/.modal.toml`) into the store. LEAK-SAFE: it runs on the box, reads each
  source locally, and POSTs the value straight to manta-server — values NEVER pass
  through the AI transcript (the script prints only key names + sources). Dry-run
  by default; `--apply` to import. Canonical credential files are left untouched.
- Tests: `src/server/secrets.test.mjs` (isValidKey, visibleSecrets shadowing,
  resolveSecret precedence, materializedPath, CRUD round-trip, provideSecret
  writes 0600 + returns path-not-value — 21). Pure/IO-injected logic only.

