# File transfer, outbox and upload paths

Read this on demand: upload, drag-drop, paste, screenshot, send_file, outbox, download. Moved out of the root AGENTS.md with the text unchanged.

## File transfer

All file transfer is over HTTP to manta-server — no SSH, no scp, no ControlMaster.
The server IS the box, so every operation is a direct `POST`/`GET` to
`<serverUrl>/api/*` with `Authorization: Bearer <boxToken>`.

**Drag in (upload).** Drop a file on the active terminal → `POST
<serverUrl>/api/upload?session=<name>` streams the bytes straight to
`~/.manta-uploads/<session>/<batch>/<file>` on the box. `webUtils.getPathForFile(file)`
in the preload extracts the local path (Electron 31+ removed `File.path`, so the
renderer can't read it directly). A window-level dragover/drop swallow in
`App.tsx` keeps missed drops from navigating the renderer to `file://`. The
absolute remote path is written into the PTY for claude to read.

**Click out (peek).** xterm `LinkProvider` for absolute paths + an explicit
click handler on `WebLinksAddon`. A terminal path click → `peekRemoteFile` →
the `PREVIEW_PATH_EVENT` window event → App opens the artifact preview overlay,
which reads the file with `GET <serverUrl>/api/peek?path=<abs>` (Bearer header).
Chat transcripts open paths in the Explorer instead (see "File explorer").
URL click → `shell.openExternal`. **Don't rely on WebLinksAddon's default** — its
`window.open` path gets denied by `setWindowOpenHandler` in `main/index.ts`, so
URLs silently no-op.

**Hourly cleanup** of `~/.manta-uploads/`: `find -mindepth 2 -maxdepth 2 -type d
-mmin +N -exec rm -rf {} +` deletes per-batch `<ts>` directories, then prunes
empty session dirs. Threshold is `uploadCleanupHours` in config (default 1,
`0` disables). Sweep runs once at app load + every hour after; worst-case
staleness ≈ `uploadCleanupHours + 1h`.

**Kept files** (`<session>/kept/[<ses_…>/]<batch>-<inode>/`, `uploads.mjs`): the
same hourly tick removes an attachment's folder when nothing in it was attached
or opened for 30 days (not under `0` = Never), and `session.deleted` removes the
conversation's folder, with the original upload when no other chat keeps it.
Not while a fork of it exists (a fork names the same files): they are then left
to the 30-day rule, as when the history can't be read. OpenCode 2 records a fork
in `session_v2.fork_session_id` (`fork.sessionID`), not `parent_id`; it stays
when the source is deleted, and deleting the source doesn't delete the fork.
"Last used" is the later of the file's atime and mtime. A Mac records a read only
when atime < mtime, so attaching and each sweep re-date opened files. A folder
directly under `kept/` that isn't a conversation's follows the age rule only.

**Full disk**: `/api/upload` refuses (507, a sentence the apps show) a file over
16 MB that would leave under 2 GB free, checked on the first request
(`X-Upload-Size`) and on each later piece.

**Agent → laptop push (outbox / download).** The reverse of drag-in: the remote
AI sends a file via the `send_file` tool, which manta-server copies into
`~/.manta-outbox/<sessionID>/` (the workspace-linked artifact mailbox; the AI
keeps its working copy). MantaUI detects it and can pull it to the Mac's
Downloads folder via `GET <serverUrl>/api/download?path=<relative>`.
Detection is a 3s **outbox poller** (`pollOutboxOnce` → `GET /api/outbox?session=<name>`
→ JSON listing) / the server-side `startOutboxPoller`, mirroring the screenshot
Desktop watcher's philosophy (cheap periodic check, push a toast). The outbox is
a **durable, TTL'd artifact store**, NOT a one-shot mailbox: files are
**not deleted on download** (both `/api/download` and the artifacts panel's
`/api/peek` leave the source in place), they're workspace-linked (the subdir is
the opencode session id, so each artifacts panel shows only its conversation's
files), and a server sweep (`expireArtifacts`, every 5 min) removes them once
their TTL elapses (default 7 days). The poller keeps a `seenOutboxPaths` set
(cleared on host change) reconciled against the live listing each tick so a
require-confirm toast the user hasn't answered isn't re-offered every 3s.

- **Only requested files are announced, and only once (2026-09-30).** A pushed
  file toasts ONLY when `send_file` was called with `notify: true`, which the
  tool reserves for files the user explicitly asked for; everything else lands
  silently in the Artifacts panel. The announcement is recorded as
  `announcedAt` in the file's `.manta.json` sidecar, so a server restart (which
  empties the scanner's in-memory seen-set) never re-toasts the mailbox. Before
  this, every restart re-announced every file from the last 7 days — during the
  Sep 28-29 watchdog-restart storm that meant the same week-old report popping
  up dozens of times. Files with no sidecar flag (older pushes, a bare `cp`
  into the outbox) are never announced.
- **Trust flag `allowAgentPush`** (AppConfig, default OFF, Settings UI). ON =
  download immediately + informational toast ("↓ name · saved to Downloads ·
  Reveal"). OFF = a confirm toast ("AI sent you a file · Save / ×"); the
  renderer's `saveAgentFile` calls `agentPullFile` on Save. Mirrors
  `chatAutoAllow`'s shape but is a SEPARATE flag — writing to Downloads is a
  different trust boundary than auto-allowing tool runs.
- **`downloadsDir`** (AppConfig) overrides the destination; empty →
  `app.getPath("downloads")`. Resolved in `resolveDownloadsDir()`.
- **Toast** is a single global instance like the screenshot toast:
  `agentFileToast` in the store, App.tsx owns the one `onAgentFileReady`
  listener, the active ChatPanel renders it. De-dupe on collision via
  `uniqueLocalPath` (`report.pdf` → `report (1).pdf`).
- **`/api/peek` and `/api/download` share ONE file-access policy
  (`src/server/filePath.mjs`, file explorer).** Both call `openPath`: expand
  `~`, `realpath` the path (so `..` and symlinks resolve to their real
  target), then `open(O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` and check
  that the opened file is a regular file with the same dev/ino that was vetted
  (a swap between check and open is `changed`). The bytes stream from that
  handle. Failures are `{ error, reason }` with a safe literal (class-1 500
  contract): `missing` 404, `not-file` 404, `permission` 403, `changed` / `unavailable` 503. An empty or relative path is 400 (these
  routes take absolute or `~` paths only; relative ones are resolved by
  `fs:resolve-paths` first). The `fs:*` channels use the same helper.
- **There is NO home boundary on file access (2026-11-03 explorer follow-up
  §7a; BET-1195 history).** The client is authenticated as the box user, so any
  absolute path that user can read is allowed on `/api/peek`, `/api/download`
  and the `fs:*` channels; the OS file permissions are the real limit (an
  unreadable path is `permission` / 403). Display and download must keep
  agreeing — an outbox-only or home-only guard on one of them is what made a
  file the transcript DISPLAYED fail to SAVE (the download 403'd, the desktop
  bridge returned `""`, and the renderer threw a bare "download failed").
  `media_show` (`media.mjs`) keeps its own home rule; it is a separate surface.
- **Every download REPORTS ITSELF (BET-1198) — `saveToDownloads` in
  `src/renderer/downloadFeedback.ts` is the one non-toast call site.** The
  inline-media hover/preview Download and the artifacts row were previously
  fire-and-forget: a success showed nothing and a failure showed only an
  "Uncaught (in promise)" in devtools, so the two were indistinguishable from a
  dead button — a WORKING save was reported as broken more than once. Rules:
  desktop success → a confirmation toast naming the **full destination folder**
  (`Saved dog.mp4 to /Users/x/Downloads`) + Reveal; mobile/web (`agentPullFile`
  returns `""`) → silent ON PURPOSE, the browser owns that chrome; failure → an
  error toast saying the file is still on the server. The agent-file toast keeps
  its own Save→Reveal lifecycle but shares the copy via `savedToastMessage`.
  Name the folder, never just "Downloads": `downloadsDir` makes that ambiguous.
- **The AI sends files via the `send_file` tool** (`docs/opencode-tools/send-file.ts`,
  a manta-native opencode tool like `serve_page`). It POSTs the file path + its
  `context.sessionID` to `POST /api/outbox/push`, which copies the file into
  `~/.manta-outbox/<sessionID>/` (workspace-linked) and hands it a TTL (default
  7 days, or `ttlHours:0` for never). The installed V2 plugin and the standalone
  V1 registrar share the implementation; see `docs/opencode-tools/INSTALL.md`
  for the standalone copy layout. The legacy `/send-file` markdown command
  (`docs/opencode-commands/send-file.md`) still works for a bare `cp` to the
  root, but that path is NOT workspace-linked.
- **Mobile** has no Mac Downloads folder (the server IS the box). A server-side
  outbox poller (`src/server/outbox.mjs`, `startOutboxPoller` wired in
  `index.mjs`) `readdir`s `~/.manta-outbox/` locally every 3s and publishes
  `{kind:"agentFile"}` bus events; the httpApi shim's `onAgentFileReady`
  subscribes to that kind. Every detection is a CONFIRM toast (`autoPulled:false`)
  — there's no silent disk write to a phone/browser. Tapping Save calls
  `agentPullFile`, which triggers a browser download via `GET /api/download`
  (`src/server/index.mjs`, path-traversal-guarded to `~/.manta-outbox/`). The
  download is **non-destructive** — the source stays until the TTL sweep
  reclaims it. The mobile `agentPullFile`
  returns `""` (no OS path to reveal) so the toast dismisses instead of showing
  a dead "Reveal" button; `revealInFolder` is a no-op. `MobileApp.tsx` wires the
  `onAgentFileReady` listener (mirror of `App.tsx`). Pure scan logic
  (`createOutboxScanner`, `listOutbox`) is tested in `src/server/outbox.test.mjs`.

## File upload paths (chat-mode)

Three upload paths all land in `~/.manta-uploads/<session>/<ts>/` on the remote:

1. **Drag-drop / attach** — any type and size → a chip, sent as a file. The box
   decides what goes inside the message and what is kept in `kept/` and only
   named to the agent (`promptAttachments.mjs`); the composer refuses nothing.
   A file over 16 MB goes to `/api/upload` in pieces (`X-Upload-Offset`), since a
   tunnel caps one request at 100 MB; ✕ on the chip aborts it. An `@agent` task
   takes words only: each file goes as `@path`, and `agents:dispatch` (`files`)
   moves those paths to the kept copies. A task that runs on a machine is sent
   those listed files (`attachedFiles`), and read-only and Architect tasks may open `kept/`.
2. **Paste** (`⌘V` in chat input) — intercepts `image/*` clipboard items,
    calls `uploadBuffer` IPC (bytes → Mac tmpfile → HTTP `POST /api/upload`).
    Same chip as drag-drop.
3. **Screenshot detector** — two parallel paths in `main/index.ts`:
   - *Clipboard poller* (500ms): fingerprints clipboard via `availableFormats()`
     + image size. Fires on `⌘⇧Control+3/4`. Pushes `screenshotDetected` IPC.
   - *Desktop watcher* (`fs.watch ~/Desktop`): matches
     `Screenshot YYYY-MM-DD at HH.MM.SS.png`. Fires on `⌘⇧3/4`. 300ms settle
     delay before pushing.
   ChatPanel shows a toast: "Screenshot in clipboard" / "Screenshot: <name>"
   with "Add to chat" (uploads + chip) and "×" dismiss.
   **Do NOT add `document.hidden` check** — MantaUI loses focus during the screenshot
   gesture so the event would always be dropped.

`uploadBuffer` (`src/renderer/api/httpApi.ts`): POSTs the `ArrayBuffer` bytes
straight to manta-server `POST /api/upload?session=<name>` with the Bearer token;
the server writes `~/.manta-uploads/<session>/<batch>/<filename>` and returns the
absolute remote path. (Historical: the deleted desktop-SSH `pty.ts` version
staged a Mac tmpfile + scp + remote `mv`; HTTP-only sends bytes directly.)


## `deliver` and PR artifacts (work modes W6)

- `deliver` (plugin tool `docs/opencode-plugins-v2/manta/tools/deliver.ts`, V2 only) → `POST /api/artifacts/deliver` → `src/server/work/deliver.mjs`: text, report, https link or a file of the conversation's folder becomes an artifact record. The call is verified like `send_file` (the running call of that session, same arguments); a conversation in no project is told so. Text and report bodies live in `statePath("artifacts")`, never in the row. The tool is kept direct in `tools/codemode.ts` because it sends its call id.
- A run that ends with commits and an open PR on its branch records a `pull-request` link artifact (`src/server/work/pullArtifacts.mjs`): once at run end, then a 10-minute catch-up pass (≤ 20 branches, stops on a forge rate limit). Automatic PR links are always in project and item Artifacts; they reach Ready (counts, pings) only when the autonomy setting for `merge` is `ask` or `never`, and leave it when the PR is merged or closed or the setting changes (`src/server/work/README.md`). Deliberately delivered links still reach Ready by default. Probe on the real binary: `node scripts/opencode-v2/deliver-tool.e2e.mjs`.
