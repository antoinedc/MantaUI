Tasks on machines

| task | place | status | cards | branch | machines | first message s | total s | hit by | ended right |
|---|---|---|---|---|---|---|---|---|---|
| m1 | machine | done | 1 | ok | 1 | 5.3 | 39.0 | - | yes |
| m2 | machine | done | 1 | ok | 1 | 4.9 | 38.5 | - | yes |
| m3 | machine | done | 1 | ok | 1 | 5.1 | 43.6 | shortCut | yes |
| m4 | machine | done | 1 | ok | 1 | 11.7 | 45.5 | launched near shortCut+restart | yes |
| m5 | machine | done | 1 | ok | 1 | 4.4 | 37.7 | restart | yes |
| m6 | machine | done | 1 | ok | 1 | 3.6 | 37.8 | restart | yes |
| m7 | machine | done | 1 | ok | 1 | 5.2 | 63.1 | cut | yes |
| m8 | machine | done | 1 | ok | 1 | 4.8 | 60.6 | cut | yes |
| m9 | machine | done | 1 | ok | 1 | 5.0 | 52.6 | cut | yes |
| m10 | machine | done | 1 | ok | 1 | 6.2 | 39.8 | - | yes |

ended right: 10 of 10; ran on a machine of their own: 10 of 10

launch to first message: p50 5.0 s, p95 11.7 s (target 6 s, 12 s)

Same tasks on the box

| task | place | status | cards | branch | machines | first message s | total s | hit by | ended right |
|---|---|---|---|---|---|---|---|---|---|
| l1 | box | done | 1 | ok | 0 | 2.8 | 33.8 | - | yes |
| l2 | box | done | 1 | ok | 0 | 1.7 | 33.6 | - | yes |
| l3 | box | done | 1 | ok | 0 | 1.7 | 32.8 | - | yes |
| l4 | box | done | 1 | ok | 0 | 1.8 | 33.3 | - | yes |
| l5 | box | done | 1 | ok | 0 | 1.8 | 32.9 | - | yes |
| l6 | box | done | 1 | ok | 0 | 1.7 | 32.6 | - | yes |
| l7 | box | done | 1 | ok | 0 | 2.4 | 33.2 | - | yes |
| l8 | box | done | 1 | ok | 0 | 1.8 | 32.8 | - | yes |
| l9 | box | done | 1 | ok | 0 | 1.8 | 33.5 | - | yes |
| l10 | box | done | 1 | ok | 0 | 1.8 | 32.9 | - | yes |

launch to first message: p50 1.8 s, p95 2.8 s

main thread: {"remote":{"mainSecondsPerWallSecond":0.05737939818500237,"idle":0.007620918574718876,"avgRunning":2.509630708734727,"perRunningTask":0.019827012570853536},"local":{"mainSecondsPerWallSecond":0.07742730853654871,"idle":0.007620918574718876,"avgRunning":2.472455760471888,"perRunningTask":0.028233625481940562},"coordinatorDuringRemote":0.02127049832829165}

events: {"shortCut":{"from":1798176034727,"to":1798176039728,"during":["m3"],"turnEndedInside":true,"reconnects":1},"restart":{"from":1798176052738,"during":["m4","m5","m6"],"to":1798176059037},"cut":{"from":1798176092062,"during":["m7","m8","m9"],"doneWhileCut":0,"to":1798176132067,"reconnects":1}}

request to the real model host from a machine: [{"tag":"m1","status":"401"}]

eleventh task on a full box, its machine setup failing (#2204): {"queuedUnderSameId":true,"queuedAfterS":7.531,"machinesAsked":1,"refusal":"runs on the box: its machine could not be prepared (the setup command failed (1); its output is on the machine)","records":1,"status":"done","place":"box","cards":1,"branch":"ok","turnsStarted":1,"commits":1,"mostRunning":10,"error":null,"right":true}

snapshot built in 43.7 s; warm-up task: {"place":"box","status":"done"}
