# Engine study 2: prototype and load test (throwaway, not product code)
- `pi-host/`: `host.mjs` (Pi's library), `durable-host.mjs` (Pi Durable), `claude.mjs` (runs today's Claude add-on on Pi), `store.mjs` (SQLite history), `check.mjs` (23 feature checks; runs locally, no network).
- `bench.mjs`, `mock-model.mjs`, `setup.sh`: the load test. Only on a throwaway VM: `setup.sh` redirects Anthropic's address to the scripted model.
- `request-diff.mjs`: compares what two engines sent to Anthropic.
- `results/`: `runs.txt` (one line per run; the prefix is the VM job; tag `J` = sessions out of step; lines with `err` are failed runs, repeated in a later job), `request-diff.txt` (A = opencode 2.0.30, B = Pi), `feature-check.txt`.
