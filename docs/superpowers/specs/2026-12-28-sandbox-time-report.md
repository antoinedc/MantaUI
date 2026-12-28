# Where sandbox time goes: technical spec and Dev brief

Status: ready to build. The user approved the mockup as shown on 28 Dec 2026, with the 10 **latest** tasks per project.
Looks, wording and states: `docs/screens/servers/time-report-mockup.html` and `time-report.md` (they win). This spec settles the rest.
Measured rules: `2026-12-28-sandbox-time-report.prototype.mjs` (label rules, step folding, label cases).

**Choice:** nothing new is recorded. When the page asks, a background thread reads the task records that changed since last time, and keeps
a small summary per task in a file. No timer, no work at start-up, nothing on the machines.

| Option | Verdict |
|---|---|
| Summary brought up to date when the page asks, in the existing database thread | **Chosen.** Costs nothing while nobody looks; fills in old tasks by the same path |
| Coordinator writes a summary as records arrive | No: work on every record, a schema change, and a separate fill for old tasks |
| Read everything at each refresh | No: 5 to 9 s today for five days of tasks, about six times that at 30 days |

Measured on the maintainer's box, 28 Dec (1.36 GB store, 105,800 records, 1,361 conversations): open the reader 0.13 to 0.26 s, list
conversations 0.03 s, read and label everything 5.4 to 8.5 s, slowest single conversation under 0.1 s.

## 1. What counts as a sandbox
A record counts when the worker that wrote it (`part.writer_worker` → `worker.data.link.kind`) is **neither `local` nor `byo`**: not this box,
not the user's own server. Every other kind is a rented sandbox, so a provider added later counts with no change here.
- Provider id = the kind without a final `-task`. The page finds its name in `servers:list`'s `sandboxes` by id; without a match it shows the id.
- A **task** is a job: the run key without `:<attempt>`. All its attempts and conversations are one row. Title and project come from the newest one.
- Attempts that were abandoned count (`openStoreReader(path, { abandoned: true })`): the time was spent.

## 2. Labels
Ten kinds: `tests`, `model`, `git`, `builds`, and in Other `checks`, `installs`, `waiting`, `commands`, `files`, `between`. The page adds an unknown
kind from a newer box to Other. `files` is every tool that isn't a shell command.
- A command is parsed with `unbash`; each program it runs, with its words, is looked at. File text, comments and here-documents never count.
- Programs that only read, print or move files are ignored. Git programs count only as git, so a commit message can't make a test.
- One label per command, the first that matches: tests, builds, checks, installs, waiting, git; otherwise `commands`.
- Waiting = `sleep` of 10 s or more, any `sleep` in a loop, `tail --pid`.
- Rules and 109 cases (JS, Python, Go, Rust, Java, Ruby, Swift, .NET, PHP, Docker, make): the prototype. Take them over; don't add tools beyond them.
- A parse that throws or a missing command text → `commands`. Known and accepted: a script called by name, or `pnpm $step` in a loop, is `commands`.

## 3. Time
Intervals, from `payload.time`:
| Record | From | To |
|---|---|---|
| `assistant` | `created` | `streamed`, else `completed` |
| `tool` | `ran`, else `created` | `completed` |
| Background command (its result has a `shellID`) | the same start | `created` of the `synthetic` record with that `shellID` |

- **Overlap:** each moment counts once: model; then a foreground command or tool in the order tests, builds, checks, installs, git, commands, files;
  then a background one in that order; then waiting, foreground or background.
- **Nothing recorded:** up to 2 minutes is `between`; longer is a pause, shown and not counted. This also covers the time between two rounds.
- **Still open:** if any of the task's runs isn't `terminal`, an open model reply, a tool that has `ran`, or a background command counts up to now.
- **Never closed, task over:** left out. (17 of 1,027 background commands; nearly every unfinished foreground command belongs to a running task.)
- **Running** = a run of the task that isn't `terminal`. `now` is the open interval that wins the order above, with its own start.

**Steps** (`steps` in the prototype; 48 of the mockup's 53 finished tasks come out the same within seconds, the rest differ by a row's edge):
- A slice of one command gets its own row from the longer of 60 s and 2% of the task's counted time. Everything between folds into "Model working",
  which names the kinds inside that add up to 20 s or more. A folded row under 30 s is left out.
- The same kind again after less than 60 s of folded time is the same row, with its number of runs. A pause is its own row.
- The slice running now always has its own row, whatever its length, and is last.

## 4. The summary
File: `statePath("sandbox-time.json")`, mode 0600: `{ v, tasks: { <jobId>: { sig, live, from, to, provider, ms: { <kind>: n } } } }`.
**No title, no command text.** Titles are read from the store at each answer. About 200 bytes a task.
- `sig` = number of conversations and newest `conv.time_updated`. (No message was newer than its conversation in 1,140.) A task is read again
  when `sig` changed, or when it was `live` last time.
- `v` goes up when a label or time rule changes: the file is then built again. An unreadable file: the same.
- **Where:** in the database worker thread, which reads the store read-only and writes this file (temporary file, then rename). Never on the main thread.
- **Budget:** 8 s a call, newest tasks first, checked between conversations; what is done is saved. If some are left the answer says `reading: true`.
  One update at a time: calls that arrive meanwhile share its answer.
- **Old tasks:** the first opening after the normal update fills them in, by this path. Expected once: one or two calls at today's size.
- **Kept:** tasks whose first conversation began in the last 30 days; older entries go at the next update.
- **Deleted task** (`closed` in the store): gone from the report with its time, at the next reading. **Removed project:** its remaining tasks stay under its
  last known name, else the project id without its final `-<10 hex>`.
- No store file: an empty report.

## 5. Period
A task belongs to the period by its start, whole. `since` = start of the first task while no task is older than 30 days ("since 24 Dec");
otherwise `null` ("in the last 30 days"). Days are in the viewer's time zone.

## 6. Between box and page
Two channels beside `servers:list`; types in `src/shared/servers.ts`.
```ts
type TimeKind = "tests"|"model"|"git"|"builds"|"checks"|"installs"|"waiting"|"commands"|"files"|"between";
type TimeSplit = Partial<Record<TimeKind, number>>;          // ms, counted time only
interface TimeTask { id: string; title: string; provider: string; from: number; ms: TimeSplit; rev: string;
                     running?: true; now?: { kind: TimeKind; since: number } }
interface SandboxTime { at: number; since: number | null; reading?: true; tasks: number; providers: string[]; ms: TimeSplit;
                        projects: { id: string; name: string; running: number; ms: TimeSplit; tasks: TimeTask[] }[] }
interface TimeStep { from: number; to: number; kind: TimeKind | "pause"; runs: number; inside?: TimeSplit; now?: true }
// servers:time      ()       → SandboxTime | ServersError
// servers:timeSteps ({ id }) → { from: number; to: number; steps: TimeStep[] } | ServersError
```
- `servers:time` carries projects (most time first) and each one's 10 latest tasks, running first, then newest start. Opening a project loads nothing.
  `servers:timeSteps` is called only when a task is opened: one task, "user" lane, 5 s limit.
- `at` is the box's clock: "running for" is `at − since`, so a wrong clock on the screen's side doesn't show. `rev` is the summary's `sig`.
- **Errors:** both answer `{ ok: false, code: "failed", message: "Your box couldn’t read this just now. It tries again by itself." }`; the cause goes to
  the log only (class-1 rule). An unknown id: `not_found`, same sentence. Neither channel ever returns command text, a path or an error's text.
- **Older box:** the channel is unknown (`isUnknownChannelError`) → "Update your box to see where sandbox time goes".

**What the page shows**
| Answer | Shown |
|---|---|
| none yet, or `reading` | Skeleton card; on `reading`, asks again after 1 s |
| Error, nothing read before | The error sentence in the card |
| Error after a good answer | The last figures stay, with the sentence above them |
| `tasks: 0`, a provider that isn't `off` | "No task has run in a sandbox yet. …" |
| `tasks: 0`, every provider `off` or none | No group at all |
| `providers` has more than one | Each task names its provider |
| `running` without `now` | The dot with "Running now" |

## 7. The 30-second refresh
`SandboxTime` reads for itself every 30 s while the page is open; a slow or failed read never touches the servers' list.
- What is open is a set of project and task ids in the component, not tied to the data. Rows are keyed by id, so an update keeps their elements.
  With one project, it is opened once, at the first answer only.
- After each answer, steps are read again only for open tasks whose `rev` changed or that are running; the old steps stay until the new ones are in.
- React moves rows when the order changes, and a moved button can lose focus: after an update, if the focus fell to the page's body, give it back
  to the same row's button without scrolling; if that task is gone, to its project's button; else to the group's heading.

## 8. Checks
Acceptance criteria:
1. A worker of an invented kind `acme-task` is counted, with provider `acme`; `local` and `byo` are not.
2. All 109 label cases pass; a parser that throws gives `commands`.
3. Fixture tasks prove: model over a command; a background command; waiting under a background test; a gap of exactly 2 min and one longer; an open command in a
   running and in a finished task; two attempts as one task.
4. Steps: the 60 s / 2% limit, runs merged, 20 s and 30 s limits, a pause, a short running command with its own row.
5. A second reading with nothing changed reads no records of finished tasks; a changed one re-reads only that task. A different `v` or a damaged file rebuilds.
6. With a budget too small for all, the answer has `reading`, and repeated calls reach the same totals as one unlimited call.
7. A deleted task leaves list and totals. A task older than 30 days isn't counted and `since` becomes `null`.
8. A marker placed in command, output and error text appears in neither answer nor the file.
9. The reading runs in the worker thread; the store's file is opened read-only.
10. Page: every state of section 6; opened rows and focus survive a refresh that reorders rows; steps are asked for only on opening.
11. Mockup and page agree at 1280, 800 and 390 px, light and dark. There is no control other than the row buttons.

**Real-data check:** `scripts/sandbox-time-check.mjs [--until <ms>]` runs the product's own code on this box's store, read-only, without the 30-day limit and
without writing the file, and prints totals only. With `--until 1798475580000` (28 Dec, 17:33 CET), limits against the first calculation:
| | First calculation | Prototype | Allowed |
|---|---|---|---|
| Tasks | 992 | 992 | ± 1% |
| Active hours | 410.3 | 411.7 | ± 1% |
| Tests | 61.4% | 61.9% | ± 2 points |
| Model | 16.2% | 16.1% | ± 1 point |
| Other commands / waiting | 10.6% / 2.1% | 9.1% / 3.1% | ± 2 points each |
| Git / builds | 5.0% / 1.0% | 5.2% / 1.1% | ± 1 point each |
| Checks / files / between / installs | 1.8 / 1.2 / 0.4 / 0.3% | 1.7 / 1.2 / 0.4 / 0.2% | ± 1 point each |

The shift from other commands to waiting is wanted: loops that wait for a file were unsorted before.

## 9. Libraries considered
npm registry, npm download counts and GitHub, read 28 December 2026.
| Need | Library | Facts | Choice |
|---|---|---|---|
| Read shell commands | `unbash` | 6.0.6 (6 Dec 2026), ISC, no dependencies, 366 KB, 37.3 M/week, 161 stars | **Chosen.** Full syntax tree. 30,456 real commands: 1 with a parse error, none threw, 0.08 ms on average, 9 ms at most |
| | `shell-quote` | 1.12.1 (28 Dec 2026), MIT, 27 KB, 95 M/week, 71 stars | No: a flat word list; no loops, here-documents or nested commands |
| | `tree-sitter-bash` | 0.25.1 (Dec 2025), MIT, 19.8 MB, 2.5 M/week, 340 stars | No: native or WebAssembly parts on every box |
| | `sh-syntax` | 0.8.7 (Nov 2026), MIT, 4.3 MB WebAssembly, 0.7 M/week, 74 stars | No: twelve times the size for the same tree |
| | `bash-parser` | 0.5.0 (2017), MIT, 21 dependencies, 34 K/week, 230 stars | No: no release since 2017 |
| | Own patterns only | Tried: 62.5% tests, same cases | No: needs its own quote and here-document handling |
| Store the summary | One JSON file | about 1.2 MB at 6,000 tasks (200 a day × 30 × 200 bytes) | **Chosen**; a database adds a schema for one reader |
| Bars, opening rows | Existing styles, a button with `aria-expanded` as in `StepsLine` | in use | **Kept.** Not `<details>`: the open state must outlive reordering and drive loading, and the row's head holds columns |

## 10. Risks
- Figures are estimates; the page says so. A background server left running counts while its task runs and drops out when the task ends.
- At 30 days the first reading may take about a minute of skeleton (six times today's 5 to 9 s), once per box or rule change.
- The task store itself is never trimmed (1.36 GB after five days). Not part of this work.

---

# Dev brief (one task)

One task: box and page share one contract, and the page can't be checked without the box's answers.

**Goal:** build "Where sandbox time goes" in Settings → Servers exactly as the approved mockup shows, by this spec.

**Read first:** `AGENTS.md`; this spec and its prototype; `docs/screens/servers/time-report.md` and `time-report-mockup.html`;
`src/coordinator/store/readers.mjs`; `src/server/dbOffload.mjs`, `dbWorker.mjs`, `dbTasks.mjs` (`TASKS`); `src/server/serversApi.mjs`;
`src/renderer/settings/ServersCard.tsx`, `SandboxParts.tsx`, `serversView.ts`; `src/renderer/work/StepsLine.tsx`; `docs/repo-notes/opencode-v2-upgrade.md` (heavy reads).
Load the `modern-web-guidance` skill before any page code (guides `accessibility`, `size-aware-styling`, `responsive-table`).

**Files you own**
- New: `src/server/sandboxTime/labels.mjs`, `slices.mjs` (time rules, steps), `task.mjs` (worker side, summary file), `api.mjs` (main thread: names, order, one update at a
  time), with tests beside them; `src/renderer/settings/SandboxTime.tsx`, `sandboxTimeView.ts`, with tests; `scripts/sandbox-time-check.mjs`.
- Changed, only as far as needed: `src/shared/servers.ts`, `types.ts`, `api.ts`; `src/server/dbTasks.mjs` (two tasks), `dbOffload.mjs`, `dbWorker.mjs`, `serversApi.mjs`, `rpc.mjs`,
  `index.mjs`; `src/renderer/api/httpApi.ts` and its lists in `httpApiWork.test.ts`, `demoCoverage.test.ts`; `ServersCard.tsx` (mount it under Sandboxes);
  `settingsWm.css`; `package.json` and lockfile (`unbash` 6.0.6 exact, in `dependencies`).

**Order**
1. Types and channels. 2. Labels, slices, steps from the prototype, then delete the prototype and point this spec at the product files.
3. `runDbTask(…, { store: "only" })`: opens only the coordinator's store (`abandoned: true`), never OpenCode's database; resolves `null` without a store file; same limits.
4. Summary and answers. 5. The real-data check: stop and report if a figure is outside its limit; don't tune rules to one project.
6. The page.

**Settled, don't reopen:** no timer or start-up work; no setting, filter, sort, export or other control; no provider, project or path of this box in code or
tests (`acme` for an invented provider, `atlas`, `harbor` for projects); no command text in file, answer or log.

**Verify while iterating** (targeted only)
```
npm run test:file -- src/server/sandboxTime/*.test.mjs src/server/dbOffload.test.mjs src/server/serversApi.test.mjs
npx vitest run src/renderer/settings src/renderer/api/demoCoverage.test.ts src/renderer/api/httpApiWork.test.ts
node scripts/sandbox-time-check.mjs --until 1798475580000
```
**Once at the end,** on a Freestyle VM, in the background, never on this box:
```
~/.local/bin/fs-run.sh mantaui "$PWD" 'npm ci && npm run typecheck && npm test && npm run build:mobile'
```
Compare the page with the mockup in a browser at the three widths, light and dark, and at every state of section 6; keep the screenshots out of the
repository when they show real project names.

**Bounds:** no features, files, docs or refactors that weren't asked for. Commit on your branch; no merge, release or deploy.

**Report (short):** branch and commit; each acceptance criterion with the test or check that proves it; the real-data table; the last full check's result; anything that
differs from the mockup and why; what you couldn't verify.

**On return:** when @dev returns the branch, send it to an independent review against section 8 before the merge.
**After the update is live:** open Settings → Servers on the box. The skeleton gives way to figures near those of the real-data check, and a running task
shows its dot and "running for".
