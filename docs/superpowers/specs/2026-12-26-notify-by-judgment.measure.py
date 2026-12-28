#!/usr/bin/env python3
"""Notifications per day by source. Read-only; bounded (never scans the OpenCode database: one indexed read per session named in the log).
  journalctl --user -u manta-server --since "2026-12-22" -o short-iso | grep -F '[push] route' > /tmp/opencode/route.txt
  python3 <this file> /tmp/opencode/route.txt [~/.manta/routines.json] [~/.local/share/opencode/opencode.db]
A log line with source= (after brief A) is counted by it. Before that: a `notify` with a session is the tool or a reminder; one without is a
routine or a box notice, split by the runs' own notifiedAt (within 5 s). notifiedAt keeps only a run's LAST notification, so routines are a floor."""
import collections, datetime, json, os, re, sqlite3, sys
log = sys.argv[1]
rt = os.path.expanduser(sys.argv[2] if len(sys.argv) > 2 else "~/.manta/routines.json")
db = os.path.expanduser(sys.argv[3] if len(sys.argv) > 3 else "~/.local/share/opencode/opencode.db")
runs = []
if os.path.exists(rt):
    runs = sorted(r["notifiedAt"] for r in json.load(open(rt)).get("runs", []) if r.get("notifiedAt"))
days, sids, first, last = collections.defaultdict(collections.Counter), collections.Counter(), None, None
for l in open(log):
    m = re.search(r"^(\S+).*\[push\] route kind=(\S+) sid=(\S+)", l)
    if not m: continue
    t = datetime.datetime.fromisoformat(m[1]).timestamp() * 1000
    first, last = first or t, t
    src = re.search(r"source=(\S+)", l)
    if src: s = src[1]
    elif m[2] != "notify": s = m[2]
    elif m[3] not in ("null", "undefined"): s = "notify: tool or reminder"; sids[m[3]] += 1
    elif any(abs(r - t) < 5000 for r in runs): s = "notify: routine"
    else: s = "notify: box notice, forge rule or unmatched routine"
    phone = "phone now" if "mobileNow=true" in l else "phone parked" if "deferMobile=true" in l else "desktop only"
    days[m[1][:10]][s] += 1; days["all"][s] += 1; days["all"]["  " + phone] += 1
for d in sorted(days): print(d, dict(days[d].most_common()))
if sids and os.path.exists(db):
    c = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5); kinds = collections.Counter(); calls = 0
    for s, n in sids.items():
        r = c.execute("SELECT parent_id FROM session_v2 WHERE id=?", (s,)).fetchone()
        kinds["unknown session" if not r else "subagent" if r[0] else "chat or task"] += n
        calls += c.execute("SELECT count(*) FROM session_message WHERE session_id=? AND time_created BETWEEN ? AND ? AND data LIKE '%\"notify\"%'", (s, first - 60000, last)).fetchone()[0]
    print("notify with a session, by session:", dict(kinds), "| messages naming the tool (rough):", calls)
