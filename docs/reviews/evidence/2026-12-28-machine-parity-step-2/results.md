# Machine parity step 2: real-machine results

Test machines: short-lived Freestyle VMs named `dev-mantaui-…`. Model scripted; server, job engine, coordinator, worker, OpenCode real.

## A. Setup unchanged, `server`: works on this branch

`result-A.txt`. Joining the server, preparing the project and starting three tasks on it all passed. The two FAILs and the stop are the old scenario's
own checks for the "Machine:" line, which is on another branch.
