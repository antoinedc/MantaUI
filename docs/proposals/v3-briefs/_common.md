## Rules for every v3 unit (copied into each brief)

- **Repo**: MantaUI (`/home/dev/projects/better-ui`, npm, Node 24). Create your own worktree and branch from `origin/main` (branch name in your brief). Commit on that branch and push it. **No pull request, never merge, never force-push, never touch another checkout.**
- **Read first**: the repo's `AGENTS.md` (paths via `statePath()`, error-body classes, no main-thread work proportional to store size, test conventions). Read the proposal at the pinned commit: `git show fad4f636:docs/proposals/2026-12-14-manta-coordinator-workers-v3.md` (Appendix A = protocol, Appendix B = state machines/invariants/scenarios; both normative).
- **Heavy work never runs on this box** (no full test suite, no full typecheck, no build, no docker). Run them on Freestyle only:
  `~/.local/bin/fs-run.sh mantaui <your-worktree> '<cmd>' dev-manta-base`
  e.g. `'[ -d node_modules ] || npm ci; node --import ./scripts/testSandbox.mjs --test tests/worker-conformance/*.test.mjs'`. Run it with the Shell tool's background mode. If the `dev-manta-base` snapshot doesn't exist, say so in your report; don't create or delete snapshots. Freestyle VMs are pre-approved; fs-run always deletes its VM.
- **Fix loops run targeted tests only** (your files); the full check (`npm test` + `npm run typecheck` on Freestyle) runs once at the end, and again only if code changed after it.
- A single small test file or `git`/`grep` may run locally.
- **No new dependencies** unless your brief allows one. `ws` and `ajv` are already dependencies.
- **No user-facing control, screen or workflow step.** CLI only where your brief says so.
- **Don't change the frozen contract.** If the spec is wrong or ambiguous, stop that part, write the question and your proposed answer in your report, and carry on with the rest.
- **Report** (last message): branch and head sha; what you built (files); each acceptance test and how you ran it (the fs-run command and its result line); what you didn't do and why; open questions. Claims without a command and result count as not done.
