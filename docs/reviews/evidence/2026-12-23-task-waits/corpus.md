# Corpus gate: the good ends of 22 December (UTC), old rule and new (2026-12-23)

Replayed through `decideEnd` (`src/shared/jobEnd.mjs`) from session ids, record types and times only: the box's job log and OpenCode's history, read-only. No message or command text was read out.

- Rounds that ended well: 841 in the log; 835 matched to their session.
- No command running at the old end: 602, every one ends at the same moment (differences: 0).
- Held by the new rule: 233. Later by (min): median 9.2, 90th 34.7, 95th 60.0, longest 116.9. Extra slot time: 58.0 h.
- Limits of the replay: inbox items and unreadable lists are not in the history. Where a message was sent after the old end, the end given is when the command ended (its turn after that would add to it). A command's end is when its notice reached the session.

| Job | Commands running | Ends later by (min) | How |
|---|---|---|---|
| 941d58b5 | 1 | 0.4 | ends with its command (a message came after it in history) |
| a585acee | 1 | 0.9 | ends with its command (a message came after it in history) |
| a12bf8a6 | 1 | 1.1 | ends at the real end |
| a214a1ce | 1 | 1.2 | ends at the real end |
| cd4b1975 | 1 | 1.3 | ends with its command (a message came after it in history) |
| d528af9b | 3 | 1.4 | ends with its command (a message came after it in history) |
| 9419b9f0 | 1 | 2.1 | ends with its command (a message came after it in history) |
| 2e82f850 | 2 | 2.2 | ends with its command (a message came after it in history) |
| 1ee1b017 | 2 | 2.4 | ends at the real end |
| ac9fa6e7 | 1 | 2.4 | ends with its command (a message came after it in history) |
| 1246f534 | 1 | 2.4 | ends at the real end |
| db5e063a | 1 | 2.6 | told its commands are gone |
| 40f8f140 | 1 | 2.9 | ends at the real end |
| 044097bc | 2 | 2.9 | ends at the real end |
| baada52a | 3 | 3.0 | ends at the real end |
| 37bb7a9a | 1 | 3.1 | ends at the real end |
| 2dfdb32e | 1 | 3.4 | ends with its command (a message came after it in history) |
| 8609f8f3 | 2 | 3.4 | ends at the real end |
| fa61ee6b | 2 | 3.4 | ends at the real end |
| 6574642b | 1 | 3.5 | ends at the real end |
| b17872b3 | 1 | 3.7 | ends at the real end |
| 308dff86 | 2 | 3.9 | told its commands are gone |
| ae0b2949 | 1 | 4.1 | ends at the real end |
| 1920687c | 1 | 4.2 | ends at the real end |
| d514e89d | 2 | 4.2 | ends at the real end |
| af862ce3 | 2 | 4.2 | ends at the real end |
| bfe67cfa | 1 | 4.3 | ends at the real end |
| 49386242 | 1 | 4.3 | ends with its command (a message came after it in history) |
| baea8164 | 2 | 4.3 | ends with its command (a message came after it in history) |
| 4ba0bafa | 1 | 4.8 | ends at the real end |
| 4c8bbea9 | 2 | 4.9 | ends at the real end |
| 03da8f34 | 1 | 5.0 | ends at the real end |
| 8bfd7688 | 2 | 5.2 | ends at the real end |
| effa73ac | 2 | 5.3 | ends at the real end |
| 83faea1b | 1 | 5.3 | ends with its command (a message came after it in history) |
| 8d7de729 | 1 | 5.4 | ends at the real end |
| a9c50bcc | 1 | 5.4 | ends at the real end |
| d13be1d0 | 2 | 5.4 | ends at the real end |
| 13d31c78 | 1 | 5.4 | ends at the real end |
| 3e444753 | 2 | 5.4 | ends at the real end |
| 8cae9b45 | 1 | 5.4 | ends with its command (a message came after it in history) |
| 0d4c474d | 1 | 5.4 | ends with its command (a message came after it in history) |
| 66e0386d | 2 | 5.5 | ends at the real end |
| 89b4f9c4 | 1 | 5.6 | ends at the real end |
| f0e268e1 | 1 | 5.6 | ends at the real end |
| 2ac0d043 | 2 | 5.8 | ends with its command (a message came after it in history) |
| 531cfb81 | 1 | 5.8 | ends at the real end |
| fc50f7ac | 1 | 5.8 | ends at the real end |
| 35c17402 | 2 | 5.9 | ends at the real end |
| 865d08d3 | 2 | 5.9 | ends at the real end |
| 5cf9a63d | 1 | 6.0 | ends at the real end |
| 8278fc5e | 1 | 6.1 | ends at the real end |
| 21a43eba | 1 | 6.1 | ends at the real end |
| 84102a87 | 1 | 6.1 | ends at the real end |
| 56744b20 | 1 | 6.1 | ends at the real end |
| 90f45bad | 1 | 6.2 | told its commands are gone |
| c0d71e86 | 1 | 6.2 | ends at the real end |
| e6c4e665 | 1 | 6.2 | ends at the real end |
| dfa1a4c3 | 1 | 6.2 | ends at the real end |
| 9d617120 | 1 | 6.3 | ends at the real end |
| a7432919 | 2 | 6.3 | ends at the real end |
| 1f05f562 | 1 | 6.4 | ends at the real end |
| f127ce89 | 1 | 6.4 | ends at the real end |
| 7c18d712 | 1 | 6.4 | ends at the real end |
| f3bfff3d | 1 | 6.4 | ends at the real end |
| 1d5ca27d | 1 | 6.5 | ends at the real end |
| ccd7824a | 1 | 6.5 | ends at the real end |
| 7fed2cd3 | 1 | 6.6 | ends at the real end |
| 1a5969bb | 1 | 6.7 | ends at the real end |
| 90ea54ee | 2 | 6.7 | ends at the real end |
| 1e87310d | 1 | 6.8 | ends at the real end |
| b35b55e7 | 5 | 6.8 | ends at the real end |
| 157fc427 | 1 | 6.8 | ends at the real end |
| 99825722 | 2 | 6.9 | ends at the real end |
| 1abb4446 | 1 | 6.9 | ends at the real end |
| 901ca0a8 | 1 | 6.9 | ends at the real end |
| 48659c96 | 1 | 6.9 | ends at the real end |
| da09ef11 | 1 | 6.9 | ends at the real end |
| 49a401e3 | 1 | 6.9 | ends at the real end |
| 44da0650 | 1 | 6.9 | ends at the real end |
| 3be9ba1b | 1 | 7.0 | ends at the real end |
| dddb65dd | 1 | 7.0 | ends with its command (a message came after it in history) |
| d462c9d6 | 1 | 7.0 | ends at the real end |
| 720b37fe | 1 | 7.1 | ends at the real end |
| 1f4bbe37 | 1 | 7.2 | ends at the real end |
| d57c9e41 | 1 | 7.2 | ends at the real end |
| 188cd224 | 1 | 7.2 | ends at the real end |
| 4e283236 | 2 | 7.3 | ends at the real end |
| b5363b20 | 1 | 7.3 | ends at the real end |
| d6304acd | 1 | 7.4 | ends at the real end |
| ab9944df | 1 | 7.5 | ends at the real end |
| ab21a98b | 1 | 7.6 | ends at the real end |
| f200ae67 | 1 | 7.6 | ends at the real end |
| 5b9c957b | 1 | 7.6 | ends at the real end |
| 9eaeaf63 | 3 | 7.6 | ends at the real end |
| 253612a9 | 1 | 7.7 | ends with its command (a message came after it in history) |
| a2958776 | 2 | 7.7 | ends at the real end |
| 1bd2ea90 | 2 | 7.9 | ends at the real end |
| fa200737 | 1 | 7.9 | ends at the real end |
| 32965d25 | 1 | 8.0 | ends at the real end |
| 5693ab42 | 3 | 8.0 | ends with its command (a message came after it in history) |
| 26f33d76 | 3 | 8.2 | ends at the real end |
| 1674e881 | 1 | 8.2 | ends at the real end |
| a3e4cfb5 | 1 | 8.2 | ends at the real end |
| 31e07337 | 4 | 8.3 | ends at the real end |
| 26367035 | 1 | 8.4 | ends at the real end |
| 7387d1a3 | 1 | 8.4 | ends at the real end |
| 66c50dbd | 3 | 8.7 | ends at the real end |
| fb6f7d1f | 2 | 8.8 | ends at the real end |
| f9f00d9a | 2 | 8.8 | ends with its command (a message came after it in history) |
| ca8f866f | 1 | 8.9 | ends at the real end |
| f49d00f7 | 2 | 8.9 | ends at the real end |
| 4bae64bb | 1 | 9.0 | ends at the real end |
| 6f3392f5 | 2 | 9.0 | ends at the real end |
| 3a657ec3 | 1 | 9.1 | ends at the real end |
| cece1941 | 1 | 9.2 | ends at the real end |
| 1b9f9d3a | 1 | 9.2 | ends at the real end |
| a864b1d4 | 1 | 9.3 | ends at the real end |
| 899c718d | 1 | 9.3 | ends at the real end |
| 2c00f724 | 1 | 9.3 | ends at the real end |
| b90d180b | 1 | 9.4 | ends at the real end |
| 2f37ddea | 1 | 9.4 | ends at the real end |
| 54805774 | 1 | 9.5 | ends at the real end |
| 02adcfa5 | 1 | 9.8 | ends at the real end |
| 97497296 | 2 | 10.0 | ends at the real end |
| cd8fc843 | 2 | 10.2 | ends at the real end |
| 7f7c10ea | 1 | 10.2 | ends at the real end |
| f55347f2 | 1 | 10.3 | ends at the real end |
| aea35d19 | 1 | 10.4 | ends at the real end |
| a9835012 | 1 | 10.4 | ends at the real end |
| 2cfc2f21 | 1 | 10.6 | ends at the real end |
| 91b8813a | 2 | 10.6 | ends at the real end |
| 62d33767 | 4 | 10.7 | ends at the real end |
| 3a4153e7 | 1 | 11.0 | ends at the real end |
| be50bd70 | 2 | 11.0 | ends with its command (a message came after it in history) |
| 3db7fa6c | 2 | 11.0 | ends at the real end |
| 9b714c47 | 4 | 11.2 | ends at the real end |
| 0efea920 | 2 | 11.2 | ends with its command (a message came after it in history) |
| 528e2fe9 | 1 | 11.3 | ends at the real end |
| e81d2572 | 2 | 11.6 | ends at the real end |
| 09dedc76 | 1 | 11.9 | ends with its command (a message came after it in history) |
| 68a826e9 | 1 | 11.9 | ends at the real end |
| a7ae8380 | 1 | 12.0 | ends with its command (a message came after it in history) |
| a493abc4 | 4 | 12.1 | ends with its command (a message came after it in history) |
| 45c477fe | 2 | 12.1 | ends at the real end |
| 5c303254 | 3 | 12.2 | ends with its command (a message came after it in history) |
| b9aba573 | 2 | 12.4 | ends at the real end |
| fb5afcd1 | 2 | 12.4 | ends with its command (a message came after it in history) |
| 132115e9 | 4 | 12.6 | ends at the real end |
| 4bf8e1fb | 1 | 12.6 | ends with its command (a message came after it in history) |
| 109b07b0 | 1 | 12.7 | ends with its command (a message came after it in history) |
| d777aebf | 3 | 12.8 | ends at the real end |
| d6e3f534 | 2 | 12.9 | ends with its command (a message came after it in history) |
| 90b4aba6 | 1 | 13.1 | ends at the real end |
| 0812186c | 2 | 13.2 | ends at the real end |
| 6ff969fb | 2 | 13.3 | ends at the real end |
| c6d25c95 | 1 | 13.4 | ends at the real end |
| 20822498 | 1 | 13.6 | ends with its command (a message came after it in history) |
| ec37288a | 1 | 13.7 | ends at the real end |
| 6d1270f7 | 2 | 13.7 | ends at the real end |
| e25f6db1 | 2 | 13.9 | ends with its command (a message came after it in history) |
| d74727ef | 1 | 14.0 | ends at the real end |
| 8aca9671 | 2 | 14.1 | ends at the real end |
| 7a81d651 | 1 | 14.2 | ends at the real end |
| dc6e0b1a | 1 | 14.6 | ends at the real end |
| b4060df9 | 2 | 14.6 | ends at the real end |
| b596c977 | 1 | 14.6 | ends at the real end |
| 4cfd6734 | 1 | 14.8 | ends at the real end |
| af0437a2 | 2 | 14.9 | ends at the real end |
| 8335fa5d | 1 | 14.9 | ends at the real end |
| ec7b0f49 | 2 | 15.1 | ends with its command (a message came after it in history) |
| 25b4c28b | 1 | 15.3 | ends at the real end |
| fd8a7c26 | 1 | 15.5 | ends with its command (a message came after it in history) |
| be344dc1 | 2 | 16.1 | ends at the real end |
| b075226e | 1 | 16.1 | ends at the real end |
| 6a5c1677 | 2 | 16.3 | ends at the real end |
| e4bc845e | 1 | 16.4 | ends at the real end |
| 58417d6b | 1 | 16.4 | ends at the real end |
| 128adb5b | 2 | 16.5 | ends at the real end |
| 822c2cfe | 1 | 16.9 | ends at the real end |
| 99a2020b | 2 | 17.0 | ends at the real end |
| 750caaab | 1 | 17.2 | ends at the real end |
| cdb3495b | 1 | 17.3 | ends at the real end |
| 8009d8d6 | 1 | 17.5 | ends at the real end |
| 2b2823d9 | 2 | 17.6 | ends with its command (a message came after it in history) |
| c16bdec1 | 1 | 17.6 | ends at the real end |
| 4dbd757d | 2 | 17.6 | ends at the real end |
| 79436d23 | 2 | 17.8 | ends at the real end |
| b708f923 | 2 | 17.9 | ends with its command (a message came after it in history) |
| ecd715fc | 1 | 18.3 | ends at the real end |
| 5dd5ac25 | 3 | 18.5 | woken turn failed |
| b9769f27 | 2 | 18.8 | ends at the real end |
| 1707aa96 | 1 | 18.8 | ends at the real end |
| c2a9ce93 | 1 | 19.1 | ends with its command (a message came after it in history) |
| fbaa2cf0 | 2 | 19.1 | ends at the real end |
| b6624916 | 1 | 19.4 | ends at the real end |
| 91919f23 | 2 | 19.7 | ends at the real end |
| e7c7abab | 1 | 20.0 | ends at the real end |
| 16cd6857 | 2 | 20.0 | ends at the real end |
| 9b4678bb | 1 | 20.9 | ends at the real end |
| cddb2295 | 1 | 21.1 | ends at the real end |
| 26142857 | 2 | 21.6 | ends at the real end |
| 954f09e5 | 1 | 22.4 | ends at the real end |
| 7ee7078a | 2 | 22.5 | ends at the real end |
| 742ef9c3 | 1 | 25.0 | ends at the real end |
| 36a2de0a | 1 | 26.4 | ends at the real end |
| 2698f1f7 | 1 | 30.5 | ends at the real end |
| fd777f17 | 1 | 30.7 | ends at the real end |
| 349d0227 | 2 | 34.6 | ends at the real end |
| 971862d9 | 2 | 34.7 | ends at the real end |
| babc16a3 | 2 | 34.8 | ends at the real end |
| 5feb706e | 3 | 36.8 | ends at the real end |
| 1b51c3ab | 1 | 37.6 | ends at the real end |
| 7949e861 | 2 | 42.7 | ends at the real end |
| 57c49abd | 1 | 44.9 | ends at the real end |
| 62bf2fb0 | 2 | 45.0 | ends at the real end |
| 820fbb9a | 1 | 45.8 | ends at the real end |
| 046472ff | 1 | 54.6 | ends at the real end |
| 0b3c32b3 | 2 | 55.1 | ends at the real end |
| 8ec826d2 | 3 | 57.4 | ends at the real end |
| 06492450 | 3 | 58.2 | ends at the real end |
| a877d5dd | 1 | 60.0 | stopped at the hour |
| c5bc69dd | 1 | 60.0 | stopped at the hour |
| d27cd015 | 1 | 60.8 | stopped at the hour |
| f5c2e26f | 1 | 60.9 | stopped at the hour |
| 1e709c74 | 3 | 60.9 | ends with its command (a message came after it in history) |
| ba125f99 | 1 | 61.0 | stopped at the hour |
| 1bfdc657 | 1 | 64.8 | stopped at the hour |
| c62e1785 | 1 | 68.6 | stopped at the hour |
| 252f9edb | 1 | 70.2 | ends at the real end |
| c5437656 | 4 | 73.2 | stopped at the hour |
| 8c4bf41b | 1 | 85.1 | ends at the real end |
| ece27bea | 3 | 116.9 | ends at the real end |
