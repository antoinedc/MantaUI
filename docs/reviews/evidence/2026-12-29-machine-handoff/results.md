# A whole task started by the chat's own `agent_handoff`, on a real sandbox (29 Dec 2026)

Made-up values only, in an isolated state folder. The live box was not touched and no real secret was opened or printed.

The setup is `../2026-12-29-machine-parity-whole-tasks/`'s, with these differences (`tail.mjs.txt`):

- A real project chat on the test box calls `agent_handoff` itself. The earlier run used the engine call behind it, which is why it
  missed the two faults.
- The box's home holds 600 skill files, more than a pack takes.
- A second project has its own secret, which the task asks for.
- `agent_handoff` carries no attached file, so a second task is started with the user's @mention for that.

Run: `node sandbox.mjs <key file> <freestyle SDK index.js> <scratch>`. Real sandbox: 2 CPU, 3.8 GB.

| Check | Box side | Real sandbox |
|---|---|---|
| Started by the chat's `agent_handoff`; record has the secret tools | yes | yes |
| The user's script runs by its full path with the project's and a shared secret (hashes match) | yes | yes |
| Another project's secret | refused | refused |
| Commit delivered | yes | yes, same tree |
| `tail /dev/zero` | not run | killed, task went on, named in the machine line |
| Secret value in the message, task record or server log | none | none |

The @mention task ran on the sandbox and read the attached file at the brief's path.

Not covered: a real model (the steps are scripted), the user's own server, trust mode off (covered by the automated tests).

Every machine and image made was deleted.
