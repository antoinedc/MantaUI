# Machine parity step 2: real-machine results

Test machines: short-lived Freestyle VMs named `dev-mantaui-…`. Model scripted; server, job engine, coordinator, worker, OpenCode real.

## A. Setup unchanged, `server`: works on this branch

`result-A.txt`. Joining the server, preparing the project and starting three tasks on it all passed. The two FAILs and the stop are the old scenario's
own checks for the "Machine:" line, which is on another branch.

## B. Own server (`whole-tail.mjs.txt`, `result-B.txt`): all PASS

| Check | Result |
|---|---|
| The instruction reaches the model; the script it names runs, with a second script and the npm command | PASS |
| npm command; file by full home path; file by full project path; skill offered and read | PASS |
| Neither `sudo` nor Docker | PASS |
| Result names what was not sent (`deploy.sh`, `credentials`); no token in the result or on the server | PASS |
| Script named `git`: the task's shell runs it, the worker's own calls never do; the commit reaches the box | PASS |

Seen: the task engine (OpenCode) on the server also runs the personal `git` for its own bookkeeping (41 times in one task): it has the task's PATH.
`result-B-first-run.txt`: the first scenario named the instruction file in its command, which a task is refused, as on the box.

## C. Rented sandbox, image and account faked (`result-C.txt`): all that the fake can show PASSES

The same scenario with the worker on the test machine as a sandbox's. The setup runs no `provision.sh`, so:

| Check | Result |
|---|---|
| Instruction, script and second script, skill, Not sent note, no token, commit, `git` script not used by the worker | PASS |
| npm command | FAIL as expected: it is installed by the image, which is faked. Proven in D |
| Full home and project paths | Passed, but proves nothing: the fake sandbox shares the box's disk. Proven in D |
| `sudo`, Docker | Not testable (the fake worker runs as root). Proven in D |

## E. Spec checks

- **Check 8: PASS** (in B and C). A credential file, a hidden file and a script holding a token in `~/.local/bin`: none arrived (the machine's listing), the
  result names `deploy.sh` and `credentials`, not the token. The hidden file is never read, so it is not named.
- **Check 9: PASS** (`whole-tail-9.mjs.txt`, `result-check9.txt`, faked sandbox). Worker from `012b065a63`: its task and its follow-up are done, the second on
  the first's checkout. It gets no commands and no Claude skills, and the result doesn't say so.

## D. Real sandbox image (`d-image.mjs`, `result-D.txt`): PASS after one fix

Built by the product's own image code and `provision.sh` on the real account; a machine started from the snapshot; checks run inside the worker's
own service. Box user with Docker and `sudo` is stated by the script.

| Check | Result |
|---|---|
| Image builds with the user's commands | **FAILED at first** (`result-D-before-fix.txt`: `commands.sh: Permission denied`, no image at all). Fixed in `provision.sh`; PASS |
| npm command, copied program | PASS |
| `sudo`, Docker, inside the worker's service | PASS |
| Box's home and project paths | PASS |
| Same commands: no new image. Changed list: a new one is asked for | PASS (the second build was refused on purpose once asked) |

## Full check

`npm run typecheck && npm test` on a Freestyle machine at `82a40785`: exit 0 (renderer: 472 files, 7987 passed, 9 skipped).
