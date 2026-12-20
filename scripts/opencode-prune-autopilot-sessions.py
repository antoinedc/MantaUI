#!/usr/bin/env python3
"""Prune stale Multica autopilot opencode sessions to stop opencode.db bloat.
Deletes sessions in multica_workspaces dirs older than TTL_HOURS, plus the rows
that hang off them, then VACUUMs. Real project sessions are never touched (only
/multica_workspaces/ dirs are eligible). Idempotent.

Reads the OpenCode V2 layout: `session_v2` and its child tables. (The V1 tables
`session`, `message`, `part` and `todo` are gone; this job failed every run with
"no such table: session" after the V2 upgrade.) The child rows are deleted
explicitly, not left to the ON DELETE CASCADE of their foreign keys, because a
plain sqlite3 connection has foreign keys off.

Env: OPENCODE_DB (the database; default ~/.local/share/opencode/opencode.db),
PRUNE_TTL_HOURS (default 12).
"""
import sqlite3, time, os

DB = os.environ.get('OPENCODE_DB') or os.path.expanduser('~/.local/share/opencode/opencode.db')
TTL_HOURS = int(os.environ.get('PRUNE_TTL_HOURS', '12'))

# (table, column holding the session id), children first, the session itself last.
SESSION_ROWS = [
    ('session_message', 'session_id'),
    ('session_pending', 'session_id'),
    ('session_inbox', 'session_id'),
    ('instruction_entry', 'session_id'),
    ('instruction_state', 'session_id'),
    ('event', 'aggregate_id'),
    ('event_sequence', 'aggregate_id'),
    ('session_v2', 'id'),
]

def main():
    if not os.path.exists(DB):
        print('no db'); return
    now = int(time.time()*1000)
    cutoff = now - TTL_HOURS*3600*1000
    db = sqlite3.connect(DB, timeout=60)
    c = db.cursor()
    rows = c.execute('SELECT id,directory,time_updated,time_created FROM session_v2').fetchall()
    delete = []
    for sid, dr, tu, tc in rows:
        dr = dr or ''
        tu = tu or tc or 0
        # ONLY ephemeral autopilot workspace sessions are eligible; real projects kept.
        if '/multica_workspaces/' in dr and tu < cutoff:
            delete.append(sid)
    if not delete:
        print(f'[{time.strftime("%Y-%m-%d %H:%M:%S")}] nothing to prune (ttl={TTL_HOURS}h, total={len(rows)})')
        return
    c.execute('CREATE TEMP TABLE del_ids(id TEXT PRIMARY KEY)')
    c.executemany('INSERT OR IGNORE INTO del_ids VALUES (?)', [(s,) for s in delete])
    db.commit()
    counts = {}
    for tbl, col in SESSION_ROWS:
        counts[tbl] = c.execute(f'DELETE FROM "{tbl}" WHERE {col} IN (SELECT id FROM del_ids)').rowcount
    db.commit()
    # Best-effort space reclaim. opencode may hold an open cursor, which makes
    # VACUUM raise "cannot VACUUM - SQL statements in progress". The row
    # DELETEs above are already committed (the important part); a failed
    # checkpoint/VACUUM just defers the on-disk shrink to the next run, so
    # never let it crash the prune.
    try:
        c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        db.execute('VACUUM')
    except sqlite3.OperationalError as e:
        print(f'  (skipped reclaim: {e})')
    remaining = c.execute('SELECT count(*) FROM session_v2').fetchone()[0]
    db.close()
    print(f'[{time.strftime("%Y-%m-%d %H:%M:%S")}] pruned ttl={TTL_HOURS}h: sessions={counts["session_v2"]} messages={counts["session_message"]} pending={counts["session_pending"]} inbox={counts["session_inbox"]} | remaining sessions={remaining}')

if __name__ == '__main__':
    main()
