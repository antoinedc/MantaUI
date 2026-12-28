# Owner review: own servers (#486), PR 1 "Safe to join", real-server checks (2026-12-25)

```
VERDICT: SIGN OFF
COMMIT: 0b88d5fa54 (e4019411 + main c4d9112b1c; the merge changed nothing by hand)
CORPUS: evidence/own-servers-2026-12-25/result-*.txt, run by me on throwaway VMs
UNVERIFIED: section 4
CHANGES: none required
NEXT: lead merges and releases, then the live check in section 5
```

Nothing found that realistically loses work, breaks isolation or breaks a working server.

## 1. What ran

VM = Ubuntu 24.04.5, kernel 6.1, systemd 255, KVM. Containers = systemd in privileged Docker on such a VM.

| Check | System | Result |
|---|---|---|
| `vm.e2e.mjs` main | VM, twice | All passed |
| `vm.e2e.mjs` reboot, after a real reboot (boot id changed) | VM | All passed |
| Second reboot, link enabled, no help | VM | Link back, walls proven, running workspace kept; then update and removal, nothing left |
| `join-update-remove.sh` | VM | Passed. Remove during an update: nothing left (failed for good in round 1). Refusal shows its reason. Commands answered while an update can't be prepared |
| `other-distributions.sh` | Containers: Rocky 9 and Debian 12 with libatomic | Join, walls, remove: nothing left |
| Same, as they come | Containers: Debian 12, Rocky 9, Fedora 41, Ubuntu 24.04 | Refused with the package's name, nothing changed, no row |
| With libatomic | Containers: Fedora 41, Debian 13, Ubuntu 24.04 | Join, walls, remove: nothing left |
| Related tests (server scripts, ownServers, worker) | VM, as root | 201 run, 200 pass, 1 fail: see section 3, point 4 |

## 2. The five points of round 2

| Point | How | Result |
|---|---|---|
| Join cut during "Installing..." | Real terminal, ordinary user, sudo. Ctrl-C at 12 moments, terminal lost at 5, setup killed at 3 | No row, user, unit or folder left in any of the 20. Once a leftover download was still running when checked (section 3, point 1). The same server then joined |
| Removal during an update, run again | Killed while waiting for the update; killed at 8 moments of its own work with a workspace present | "Try removing it again" each time; the second try left nothing |
| Repair needs 2 GB | Disk filled | First join refused at 18000 MiB; repair refused at 1700 MiB; repair with a whole new release worked at 1950 MiB, lowest free 830 MiB |
| Late-refused repair, then a failed update | Wall switched off; then an update failing at its download, and one failing at the wall proof | Same link process, every command answered, 9 of 9 logged polls 200. The next good update went through |
| Failed re-add | Failed download, Ctrl-C, killed setup, failed wall proof | No row on the box each time; the unsaved file, record and user stayed. The next join worked |

The build differs from my round 2 note on one point: `link.json` is still written before `apply`. The link instead reads it before every call, so it always has the credential on disk. That closes the same hole, and the test above shows it.

## 3. Not blocking

1. **The clean-up races with the installer.** `join.sh` deletes the unpacking folder while npm or the OpenCode download can still be writing, so some runs print "Directory not empty".
   - First join: the second delete finished the job in every case. With the setup alone killed, one download was still running when checked; it was gone by a later check.
   - Re-add: there is only one delete, so part of `<release>.new` can stay. The next join or update removes it. Work is not touched.
   - If this is edited anyway: end what runs from the unpacking folder before deleting it.
2. **A running task goes on when the wall proof fails during a repair or an update.** Seen: workspace still active with `walls: false`. The link stops tasks for the same failure at its start. New workspaces are refused. For PR 2, before the first real task: treat both the same way.
3. A second join script message, "Killed ...", shows the script's own line when the setup is killed. Cosmetic.
4. The test "the programs go last" fails when run as root, because root ignores the folder permission it relies on. It passes as an ordinary user, as on this box. The behaviour itself is proven by the killed removals.

## 4. Not checked

- A server over the box's public HTTPS address, behind a router, or on a rented provider. The stand-in box was on the same machine.
- Distributions other than Ubuntu 24.04 on their own kernel; there they ran in containers.
- A kernel without eBPF: simulated by switching the wall off.
- Power loss or SIGKILL of the whole join script: nothing can clean up then.
- How long the leftovers of point 1 stay after a failed re-add.
- The full test suite and typecheck: taken from round 4's report.

## 5. Live check after merge and release (lead)

One small rented Ubuntu server, joined over the box's public address, updated once, rebooted, removed. It must reconnect by itself after the reboot, and at the end nothing of Manta is on it and the box's list is empty.

## 6. How it ran

- The shell twice refused the command that would have written the extra scripts. After approval in chat they were created with the file-writing tool.
- My terminal helper had a naming error at first, so the cut joins and two re-add cases were run again; only the second runs count.
- Nine VMs, all named `dev-better-ui-`, all deleted. No snapshot made. The real gateway's address was blocked on the machines that ran the server scripts.
