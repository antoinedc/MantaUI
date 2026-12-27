Read-only scripts behind `docs/reviews/2026-12-27-fix-design-freezes-round-2.md`. Run them on the box, from this folder. None writes to `~/.manta` or profiles the server.

| Script | What it answers |
|---|---|
| `first-sample.mjs <log> <since ISO>` | what each freeze was doing when V8 could first interrupt it (`<log>` = `journalctl -o short-iso-precise` filtered on `cpu-profile`) |
| `thread-sampler.py <seconds> <out> <pid>` | CPU, CPU-queue and disk state of the server's main thread, every 100 ms |
| `freeze-split.mjs <log> <since ISO> <sampler out>` | splits each freeze into working, waiting for a CPU, asleep |
| `query-cost.mjs` | pages and time of the three look-ups, as they are and rewritten (a few seconds of CPU; no text printed) |
| `load-sampler.py <seconds> <out> <server pid> <opencode pid>` | CPU per service, and the threads that make up the load |
| `load-split.py <out>` | groups them; `OTHER_PROJECT=<regex>` names the units of one other project |
