# temp-folder GC

Read this on demand: `src/server/tempFolderGc.mjs`, opencode's scratch folder, disk growth under `/tmp/opencode`.

- opencode's temp folder is `<tmpdir>/opencode`. A box whose scratch lives elsewhere (the dev box: `/mnt/HC_Volume_105783934/dev-cache/opencode-tmp`) names the extra folder(s) in `MANTA_TEMP_GC_DIRS` (PATH-style list) in the manta-server unit. It is an ops seam, not a user setting; there is no UI.
- One sweep a minute after boot, then hourly (`startTempFolderGc`, `index.mjs`). One `[temp-gc]` journal line per run: removed / freed / skipped with reasons (`recent`, `in-use`, `active-area`, `other-owner`, `mount`, `budget`, `error`).
- Deletes only TOP-LEVEL entries of a configured folder whose whole tree (newest file or link mtime anywhere inside; directory mtimes are ignored on purpose, a delete bumps them) is older than 48 h. Never the folder itself, never a symlink's target.
- Never deletes an entry a live process holds (cwd, open file, bound unix socket, read from `/proc`), one that holds a running task's / busy session's folder (`createActiveAreas`), one owned by another user, or one containing a mount. If the running work or `/proc` can't be read, the run deletes nothing.
- Bounded per run: 45 s (the scan gets half), 400k nodes, 8 GiB freed; async, 64 calls per batch, a yield between batches. A tree not finished is finished by the next run.
- The dev box also has `~/.local/bin/manta-disk-retention.sh` (3-day rule, outside this repo). Both can run; this one is tighter and ships to every box.
- It refuses `/`, the home folder and the system temp folder as a folder to sweep.
