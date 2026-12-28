Tasks on machines

| task | place | status | cards | branch | machines | first message s | total s | hit by | ended right |
|---|---|---|---|---|---|---|---|---|---|
| m1 | machine | done | 1 | ok | 1 | 21.7 | 55.5 | - | yes |
| m2 | machine | done | 1 | ok | 1 | 4.8 | 38.3 | - | yes |
| m3 | machine | done | 1 | ok | 1 | 4.5 | 41.7 | shortCut | yes |
| m4 | machine | done | 1 | ok | 1 | 7.8 | 41.5 | launched near shortCut+restart | yes |
| m5 | machine | done | 1 | ok | 1 | 4.7 | 38.4 | restart | yes |
| m6 | machine | done | 1 | ok | 1 | 4.7 | 38.1 | restart | yes |
| m7 | machine | done | 1 | ok | 1 | 5.2 | 66.0 | cut | yes |
| m8 | machine | done | 1 | ok | 1 | 4.6 | 57.7 | cut | yes |
| m9 | machine | done | 1 | ok | 1 | 4.7 | 55.0 | cut | yes |
| m10 | machine | done | 1 | ok | 1 | 5.7 | 39.5 | off | yes |

ended right: 10 of 10; ran on a machine of their own: 10 of 10

launch to first message: p50 4.7 s, p95 21.7 s (target 6 s, 12 s)

Same tasks on the box

| task | place | status | cards | branch | machines | first message s | total s | hit by | ended right |
|---|---|---|---|---|---|---|---|---|---|
| l1 | box | done | 1 | ok | 0 | 2.4 | 33.2 | - | yes |
| l2 | box | done | 1 | ok | 0 | 1.5 | 32.4 | - | yes |
| l3 | box | done | 1 | ok | 0 | 1.6 | 33.5 | - | yes |
| l4 | box | done | 1 | ok | 0 | 1.8 | 33.4 | - | yes |
| l5 | box | done | 1 | ok | 0 | 1.7 | 32.6 | - | yes |
| l6 | box | done | 1 | ok | 0 | 1.6 | 32.8 | - | yes |
| l7 | box | done | 1 | ok | 0 | 1.7 | 32.2 | - | yes |
| l8 | box | done | 1 | ok | 0 | 1.7 | 33.4 | - | yes |
| l9 | box | done | 1 | ok | 0 | 1.6 | 32.7 | - | yes |
| l10 | box | done | 1 | ok | 0 | 1.7 | 32.7 | - | yes |

launch to first message: p50 1.7 s, p95 2.4 s

main thread: {"remote":{"mainSecondsPerWallSecond":0.055532702591526054,"idle":0.008467400508044023,"avgRunning":2.3359889878638733,"perRunningTask":0.020147912651985796},"local":{"mainSecondsPerWallSecond":0.05922533867582521,"idle":0.008467400508044023,"avgRunning":2.4815482566648055,"perRunningTask":0.020454141091739125},"coordinatorDuringRemote":0.020739064856711877}

events: {"shortCut":{"from":1798176927875,"to":1798176932876,"during":["m3"],"turnEndedInside":true,"reconnects":1},"restart":{"from":1798176943633,"during":["m4","m5","m6"],"to":1798176949936},"cut":{"from":1798176982484,"during":["m7","m8","m9"],"doneWhileCut":0,"to":1798177022491,"reconnects":1},"off":{"from":1798177039768,"during":["m10"],"to":1798177075335}}

request to the real model host from a machine: [{"tag":"m1","status":"401"}]

eleventh task on a full box, its machine setup failing (#2204): {"queuedUnderSameId":true,"queuedAfterS":6.425,"machinesAsked":1,"refusal":"runs on the box: its machine could not be prepared (the setup command failed (1); its output is on the machine)","records":1,"status":"done","place":"box","cards":1,"branch":"ok","turnsStarted":1,"commits":1,"mostRunning":10,"error":null,"right":true}

snapshot built in 41.7 s; warm-up task: {"place":"box","status":"done"}
