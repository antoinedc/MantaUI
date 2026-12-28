"""Reads the timing lines of cloud launches and answers section 5 of 2026-12-26-fix-design-launch-limit.md. Changes nothing.

  python3 read-timings.py --since "2026-12-26 03:00"     (when the box was updated)

Own servers are left out by the kind of worker a job had, read from the coordinator's store (opened read-only), and by a wait over 100 s.
`--log FILE` and `--db FILE` are for a trial on made-up data.
"""
import argparse, collections, json, os, re, sqlite3, statistics, subprocess

a = argparse.ArgumentParser()
a.add_argument("--since", required=True)
a.add_argument("--log")
a.add_argument("--db", default=os.path.expanduser("~/.manta/coordinator.sqlite"))
a = a.parse_args()

if a.log:
    text = open(a.log).read()
else:
    text = subprocess.run(["journalctl", "-u", "manta-server", "--since", a.since, "--no-pager", "-o", "cat"], capture_output=True, text=True, check=True).stdout

if "[coordinator]" not in text:
    raise SystemExit("no coordinator line in that log: wrong log, wrong date, or no right to read it. This is not 'no launches'.")

db = sqlite3.connect(f"file:{a.db}?mode=ro", uri=True)
own = {w.get("jobId") for w in (json.loads(d) for (d,) in db.execute("SELECT data FROM worker")) if w["link"].get("kind") == "byo"}

LINE = re.compile(r"\[coordinator\] run (\S+):(\d+): (machine ready in|no machine after) ([\d.]+) s(?: \((.*)\))?$")
NEW = ["account", "made", "checked", "started", "enrolled", "engine"]
WAKE = ["prepared", "started", "engine"]
LIMIT = 30
rows, left_out = [], collections.Counter()
for line in text.splitlines():
    m = LINE.search(line)
    if not m:
        continue
    job, attempt, what, total, steps = m[1], m[2], m[3], float(m[4]), dict((n, float(s)) for n, s in re.findall(r"(\w+) ([\d.]+)", m[5] or ""))
    ready = what == "machine ready in"
    wake = "prepared" in steps or (not steps and not ready)
    if job in own or total >= 100:
        left_out["own server"] += 1
    elif not ready and total < LIMIT - 0.1:
        left_out["refused, or failed before the limit"] += 1
    else:
        if not ready:  # the rest of the time went into the step it was at
            at = next((s for s in (WAKE if wake else NEW) if s not in steps), None)
            if at:
                steps[at] = round(total - sum(steps.values()), 1)
        rows.append((f"{job}:{attempt}", ready, wake, total, steps))

fast = [r for r in rows if r[1] and r[3] < 20]
late = [r for r in rows if r[1] and r[3] >= 20]
missed = [r for r in rows if not r[1]]
print(f"cloud launches: {len(rows)} (new {sum(not r[2] for r in rows)}, wakes {sum(r[2] for r in rows)}); left out: {dict(left_out)}")
print(f"ready under 20 s: {len(fast)} | ready in 20-30 s: {len(late)} | missed 30 s: {len(missed)}")
said = len(re.findall(r"no machine within 30 s", text))
print(f"check: the server's own message 'no machine within 30 s' appears {said} times" + ("" if said == len(missed) else f", not {len(missed)}: look at the difference first"))
past = len(late) + len(missed)
if past:
    share = len(late) / past
    print(f"\n30 s or 20 s? {len(late)} of the {past} past 20 s became ready ({share:.0%}): " + ("KEEP 30 s" if share >= 0.25 else "BACK TO 20 s"))

usual = {s: statistics.median([r[4][s] for r in fast if not r[2] and s in r[4]] or [0]) for s in NEW}
print("\nusual step times, new machines under 20 s (median): " + ", ".join(f"{s} {usual[s]:.1f}" for s in NEW))


def case(steps):
    slow = {s for s in NEW if steps.get(s, 0) > max(3, 3 * usual[s])}
    provider, worker = slow & {"account", "made", "checked"}, slow & {"started", "enrolled", "engine"}
    if provider and worker:
        return "both the provider and the worker"
    if provider:
        return "provider (account, made or checked)"
    if len(worker) > 1:
        return "disk (several worker steps)"
    if worker == {"enrolled"}:
        return "network or front door (enrolled only)" if "engine" in steps else "unclear: gave up before it enrolled (network or disk)"
    if worker:
        return f"worker, {worker.pop()} only (leans to the disk)"
    return "no step stands out"


groups = collections.defaultdict(list)
for r in late + missed:
    groups["a wake" if r[2] else case(r[4])].append(r)
print("\nwhere the time went, launches past 20 s:")
for name, found in sorted(groups.items(), key=lambda g: -len(g[1])):
    print(f"  {len(found):3d}  {name}")
    for key, ready, _, total, steps in found[:5]:
        print(f"         {key} {'ready' if ready else 'missed'} {total} s  " + ", ".join(f"{s} {t}" for s, t in steps.items()))
