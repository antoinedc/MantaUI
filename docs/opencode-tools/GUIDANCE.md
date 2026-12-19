## Hard boundaries for Manta tools

Everything else about the Manta tools is in their own descriptions.

- Secrets: use them only by reference (`$(cat <path>)` inside the command that needs them). Never `cat`/`echo` the file or paste a value anywhere.
- Background jobs (`delegate`) never merge, never force-push, never touch another checkout. A draft PR is the most they open; a human clicking Create PR in the app is the only path to a non-draft PR.
- A job's result is not available when the call returns: do not report, guess or poll. Do not retry a refused/queued launch.
