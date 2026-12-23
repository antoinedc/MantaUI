# Rules for every unit (each brief says "Common rules: _common.md"; read this file first)

- **Repo:** antoinedc/MantaUI, npm, Node 24 (`.nvmrc`). Own worktree and branch from `origin/main` **after the R1 branch (`v3/r1-freeze`) is merged**. One draft PR. Never merge, force-push, deploy or touch another checkout.
- **Read first:** `AGENTS.md`; `src/shared/workerProtocol/README.md` (the frozen contract, rules D1–D18); `docs/proposals/2026-12-23-manta-workers-rev3.md`. Useful, throwaway code to learn from, never to copy blindly: `docs/reviews/2026-12-23-freestyle-worker-trial/` on the trial's branch.
- **Fix round of 23 Dec:** `R1-fix-round.md` lists what changed in the contract and what each unit adapts. It wins over a brief that says otherwise.
- **Frozen:** `src/shared/workerProtocol/`, `tests/worker-conformance/`. Something wrong there: stop that part, write the case down, go on with the rest.
- **Own only your files.** A line needed elsewhere goes in your report.
- **Off means off.** Without `workers.json` saying `enabled: true`, the server behaves exactly as today: no import with side effects, no timer, no file created.
- **Safety, every unit:** never log a credential, an enrol code or a login; never put one in an error text, an argument list or an environment listing. Tests plant a marker value and search logs and files for it.
- **No new screen, control, notification or workflow step.** No new dependency unless the brief names it.
- **Heavy runs only on Freestyle:** `~/.local/bin/fs-run.sh mantaui <worktree> '<cmd>' dev-manta-base`, in the background. Own machines: slug `dev-mantaui-…`, metadata `purpose=dev-build project=mantaui`, deleted by a trap. Never touch `ronda-*`, `prod-*`, `ap-*`, `parcel-*` or anything unnamed.
- **The live box is read-only:** its server, stores and OpenCode. Never read Manta's credentials.
- While iterating run only your tests; the full check (`npm test && npm run typecheck`) once at the end.
- **Report:** branch and commit; each acceptance check with its command and result line; what you left out and why; open questions.
- **On return: send the branch to @tech-lead for owner review.**
