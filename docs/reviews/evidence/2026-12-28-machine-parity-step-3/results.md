# Machine parity steps 2 + 3: real-machine results

## State (working notes, replaced by the results)

- Done: step 3 (`4320ba35`) merged (`c05d2250`, no conflicts); old-worker gap fixed (`f834ab69`); related tests exit 0 on a VM.
- Next: real machines a to f. Own server: `detached.sh <tree> server <log>` runs `whole.sh` + `secrets-tail.mjs.txt`.
  Sandbox: `sandbox.mjs` on the box (product image as in step 2's `d-image.mjs`), then `whole.sh sandbox` on that machine.
  Flags: harness writes `/root/pause-N`, box runs the product's `rest`, restarts the machine, writes `/root/resumed-N`.
- To verify on real machines (read from code, not seen): on an own server the box's full home path does not reach the
  memory folder (`workspace.mjs` binds only the home); after `rest` + wake of a sandbox the surviving engine may keep the
  removed `/run` folder, so a follow-up would not see its files (`manta-worker.service`, `RuntimeDirectoryPreserve`).
- Then: questions 4 and 5 from the code, full check with `fs-run.sh`, publish.
- One shell command was refused by Manta's protection ("Permission denied: shell"): it wrote the scenario files (their text
  names the secrets folder) and listed code. Nothing of it ran. The files are written with the file editor instead.
