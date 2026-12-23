# M2: the normal route. Five briefs
Common rules: `_common.md`. After M1's "go". H, I, J, K at once; then L. Each: own branch `v3/m2-<letter>`, owner review on return.

## H. Everything that reads history sees remote tasks
**Goal.** Search, usage, model ledger, knowledge capture and "how did it end" miss nothing.
**Owns:** `src/server/dbTasks.mjs`, `opencodeDb.mjs`, `src/coordinator/store/readers.mjs`.
**Build:** run the existing queries on both files (the store has the engine's two tables as views, M1-C) and merge in the worker thread, one time budget for both. Usage: `job.usage` rows booked once, with the seat.
**Accept:** the same task run locally and remotely gives the same search hits, usage totals and ledger rows; a query on one unreadable file still answers from the other and says so; no query on the main thread. Independent case: knowledge capture of a remote conversation.

## I. A task survives its machine
**Goal.** Machine lost, engine lost, follow-up days later: the same task goes on.
**Owns:** `src/coordinator/runs/recovery.mjs`, `src/worker/resume.mjs`.
**Build:** a new machine from the last delivered commit; the earlier conversation is put into the new session as the engine's own records if the engine accepts an import (prove it first), else as a summary built like today's handoff. The killed commands are named, with "check before running again". A local task continued on a machine and the reverse.
**Accept:** machine deleted mid-task → resumed once, same item, branch and card; a second loss fails and tells the lead; a follow-up after 3 days; two follow-ups at once make one round. Independent case: a stopped task is never resumed.

## J. Files and the rest of the agent tools
**Goal.** Tasks that hand over files, pages or pictures can run on a machine.
**Owns:** `src/coordinator/workers/{files,tools}.mjs`, `src/worker/files.mjs`.
**Build:** the machine uploads the bytes by hash (`HTTP.file`, 100 MiB, tied to the run); the tool call's path is replaced by the stored copy. Deliver (page, file), send_file, media, widgets, hosted pages. Questions captured as today. Secrets stay refused, with a sentence that says such a task runs on the box; asking for one marks the kind of task as unsuited, for placement.
**Accept:** each tool's answer and artifact equal the local ones; paths outside the task's folder, links and a changed hash are refused; another run's file can't be named. Independent case: a page with images next to it.

## K. More models, seats and speed
**Goal.** ChatGPT-plan and API-key models on machines; seats spread; start time down.
**Owns:** `src/coordinator/machines/{edge,logins,pool}.mjs`.
**Build:** (1) *First, a proof:* ChatGPT over plain HTTP through the edge with a real request of the user's own account, run by the lead. WebSocket fails there (trial, 23 Dec). If HTTP fails too, those models stay on the box: stop, report. (2) API-key providers by header. (3) A seat change while a task runs replaces the rule; a limit hit moves the seat as on the box. (4) One or two started machines per busy project, only if first message p50 is over 4 s in M1's numbers; their cost counts in the daily limit.
**Accept:** per provider: a task, a refresh during a task, a refused login; no login readable on the machine. Independent case: two tasks on two seats at once never mix.

## L. Default on, for the kinds that suit
**Goal.** Placement decides by itself; the box keeps what belongs there.
**Owns:** `src/coordinator/runs/placement.mjs`, `src/coordinator/machines/snapshot.mjs`, `docs/repo-notes/workers.md`.
**Build:** all projects with a recipe that built; recipes proposed from the lock file; agents that only read or edit code; tasks that asked for a secret or a box-only tool before go to the box. Machine limit from the account's plan minus 10. A daily line in the log: tasks, hours, dollars, fallbacks and why.
**Accept:** the last 7 days of launches replayed through placement: a table by reason, no unsuited task on a machine; every fallback reason has a test; switching off still works.
**Three-day watch (the lead creates the routine at release):** failure rate remote against local, first message p50/p95, box main-thread share at equal work, spend against the limit. Any lost or doubled result, or a secret found: off at once.
