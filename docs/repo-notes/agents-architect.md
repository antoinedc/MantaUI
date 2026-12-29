# Architect: project briefs, agent_read, trials

Read this on demand: agent_propose, agent_trial, briefs, trial harness. Moved out of the root AGENTS.md with the text unchanged.

## Agents are written for any project; project facts go in a brief (`draft.brief`)

An agent's instructions and skills are project-agnostic (Architect template + authoring skill). What holds only for the project the request came from is
`draft.brief` on an `agent_propose` / `agent_trial` draft (create or update; an update may carry only the brief). The SERVER picks the project
(`briefProjectOf`: the Architect job's `project`, else the registry project owning its `parentDirectory`; no project, e.g. the task runs in Manta's home, refuses the brief) and
never reads one from the model. The brief is stored as that agent's seat file (`seats/<project>.md`, `added_by: architect`, `SEAT_BRIEF_MAX`) and is part of the SAME change
record (`rec.brief`: text, project, and `previous` = the seat that was there, kept whole): written by `applyLocked` (create: inside `claimAndWriteLocked`; update: before the files move),
taken back by Undo and by an activation rollback, recovered at boot like the files. The seat is outside the snapshot folder set on purpose; Undo refuses (`conflict`) when the seat was edited after
the change. A brief that replaces an existing one is shown beside it on the card and follows the normal release levels. Trials: `trialPlan` returns `brief`; a case in that project is given it
through `dispatchPrompt` (= `buildDispatchPrompt`), and `checkTrial` refuses a trial that ran with a different brief.

## The Architect's harness: `agent_read`, two runs per case, research in trials, no model names (2026-11-30)

- **`agent_read({agent})`** (`agentRead` in `agents.mjs`, route `/api/agents/read`, plugin tool in `tools/agents.ts`): the Architect's read-only look at ONE team
  agent: `agent.md` (+ hash), every file under `skills/` (path + text) and its seat brief for the project the Architect's own task is in. Bound to the Architect's live
  call like every Architect tool (`bindArchitect`), reads through the same safe snapshot as a change record (`readSpace`: no links, 256 KiB per file, 4 MiB, 300 files)
  and takes a slug only (`SLUG_RE`), so nothing else under `~/.manta/agents` (workspace `home/`, other projects' briefs, learned rules, change store, trial results) is
  reachable. The named agents' files in the Architect's brief (`buildArchitectContext`) stay as they were. The brief also states the task's project (`This task's project:
  <name> (id <slug>)`, from `briefProjectOf`; none for a task in the user's home).
- **Trials.** Every case runs `RUNS_PER_CASE` = 2 times (`runsPerCase` dep): the entries of a trial are RUNS, named `<case> (run 1)` / `<case> (run 2)`, each with its own session,
  private copy and 15-minute ceiling; `case` / `run` are on the wire view. `agent_propose` already wants one passing verdict, with its own quote, per entry — so both runs.
  A case with no `project` runs in the project of the Architect's task (`job.project`, else the registry project owning its folder), then the agent's first seat, then an empty
  repo. A trial of an UNCHANGED update draft is allowed (`planChange(..., allowUnchanged)` from `trialPlan` only); a proposal of it still says "Nothing would change".
- **Research in a trial.** The permission rules always allowed the research tools; what refused them was `bindResearcher` (a trial session is not a task's session). A trial case's
  session now binds as that trial's own agent block (`trials.sessionInfo(sid)`), for the case's project, with the outside-query check and the per-turn caps of any task;
  `research_library_save` is refused by the binding and denied by the ruleset.
- **No model names.** `modelNamedIn` (`agentModelNames.mjs`), called by `planDraft` (so by `agent_trial` AND `agent_propose`, not by the lead's `agent_change`): the instructions, the
  project brief and any skill file the Architect WROTE are refused when they hold a provider-qualified model id, a versioned model id (`gpt-5`, `claude-opus-4-1`) or a model family
  named as the thing to use (`use Opus`, `run on Sonnet`). Not checked: evidence quotes, the agent's `model` setting, copied / installed skills (upstream's words).
- **Web search "Couldn't check this query for private material".** There is no model in that check. The plugin's guard (`webGuard.ts`) gave manta-server 5 s to answer; a busy
  server answered in 5–7 s (23 of 78 websearch calls failed on 2026-11-28/30, every one after 5.0–6.0 s), so a public query was refused. The budget is 20 s now (still fail
  closed after it) and the server logs `outside check slow: <tool> took N ms` (never the text). If it comes back, read that line first.
- **Trial concurrency stays 2 (`MAX_RUNNING_CASES`), measured** with `scripts/opencode-v2/trial-footprint.mjs` (sandboxed real opencode, scripted model, real copies of this repository,
  20 tool steps per case, box load ~15 on 8 cores): a running case adds ~70–110 MB to opencode and ~8–9 CPU-seconds over ~42 s (≈0.2 core); the cost is the PRIVATE COPY: `git clone
  --local --no-hardlinks` of a project with 889 MB of git data took 46–48 s and 926 MB of disk per run. The root disk had 4.0 GB free and a copy is refused below 3× the git data
  (2.7 GB), so a higher limit would turn queueing into "Not enough disk space" failures, or leave the root disk nearly full. Memory and CPU would allow ~4; disk allows 2.


## The Architect's task may run on a machine (2026-12-29)

- Placed like any other read-only task (`placement.mjs`): it goes when its folder is a project with a commit and nothing uncommitted. Started outside a project it has no commit, so it stays.
- Its seven routes are in `ALLOWED` (`src/coordinator/workers/tools.mjs`, `architect: true`): only a run the box started as `agent-architect` passes, never a run whose rules
  allow every tool. The session is written from the run, and `bindArchitect` checks the task's stamp again. Trials still run on the box.
- On the machine the tool-set question is answered there (`src/worker/loopback.mjs`), from the run's agent. A worker that doesn't say it knows `architect` (`knows.mjs`) would take
  these tools away, so it is not offered the run: the launch gives up and the box takes the task.
- A machine learns only about its task's own project. A trial asked from one (`t.fromMachine`: the run's record, or `workers.authorizes(req)`; never the body) runs cases only in that project, with no seat fallback, no shared knowledge and no `webfetch`; `agent_read` then returns only the learned rules for every project and for that one.
- `agent_trial_wait` is held 45 s for a machine (4 minutes on the box): a tool call there is given up after 55 s.
- **The machine writes its own conversation, so never rest a check of `propose` on it.** What `propose` relies on is the box's: the job and its stamp, the prompts of its rounds, the
  text of the fetched sources and the recorded searches, the trials' results, the open questions. `askedUser` alone doesn't say the user answered: a task with a `decision` is refused.
- An answer that leaves the box passes the secret scanner (`architectOffBox.mjs`): `agent_read` refuses an agent whose files hold a secret, `agent_propose` redacts.
