// REVIEW EVIDENCE, NOT PRODUCT CODE. Read-only: how often the commands of the last N days did something the secrets lock changes.
// Prints counts and session counts only, never a command's text (a command can hold a private value).
//   node docs/reviews/evidence/2026-12-28-secrets-lock/count.mjs [days=14] [path to opencode.db]
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const days = Number(process.argv[2] ?? 14);
const file = process.argv[3] ?? process.env.OPENCODE_DB ?? join(homedir(), ".local", "share", "opencode", "opencode.db");
const db = new DatabaseSync(file, { readOnly: true });
const KINDS = {
  "looks up who holds a port or file (lsof, fuser, ss/netstat -p)": /(^|[\s;&|(`])(lsof|fuser)\s|\b(ss|netstat)\s+-\w*p/,
  "names the box token's file": /\.manta\/auth\.json|MANTA_BOX_TOKEN/,
  "calls Manta's server by hand": /(127\.0\.0\.1|localhost):8787/,
  "names the full secrets list or OpenCode's password": /\.manta\/(secrets\.json|opencode-password)/,
  "names a saved account login": /\.manta-secrets\/accounts/,
  "names another tool's sandbox (bwrap, unshare, podman, buildah, mount)": /(^|[\s;&|(`])(bwrap|unshare|podman|buildah|mount)\s/,
  "inspects another process (strace/gdb -p, /proc/<pid>/environ|fd|cwd)": /\b(strace|gdb|py-spy)\b.*\s-p|\/proc\/[^\s/]+\/(environ|fd|cwd|maps)/,
};
const since = Date.now() - days * 86_400_000;
const IS_SHELL = (json) => `json_extract(${json}, '$.type') = 'tool' AND json_extract(${json}, '$.name') IN ('shell', 'bash')`;
const inMessages = db.prepare(
  `SELECT m.session_id AS s, json_extract(c.value, '$.state.input.command') AS cmd
     FROM session_message m, json_each(m.data, '$.content') c
    WHERE m.type = 'assistant' AND m.time_created >= ? AND ${IS_SHELL("c.value")}`,
);
// OpenCode 2.6.7 keeps replies in their own table unless told not to (Manta tells it not to on a box)
const hasParts = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'session_part'").get();
const inParts = hasParts && db.prepare(
  `SELECT session_id AS s, json_extract(data, '$.state.input.command') AS cmd
     FROM session_part WHERE type = 'tool' AND time_created >= ? AND json_extract(data, '$.name') IN ('shell', 'bash')`,
);
function* rows() {
  yield* inMessages.iterate(since);
  if (inParts) yield* inParts.iterate(since);
}
let total = 0;
const hits = new Map(Object.keys(KINDS).map((k) => [k, { n: 0, sessions: new Set() }]));
for (const { s, cmd } of rows()) {
  if (typeof cmd !== "string") continue;
  total++;
  for (const [k, re] of Object.entries(KINDS)) if (re.test(cmd)) hits.get(k).n++, hits.get(k).sessions.add(s);
}
console.log(`${total} commands in ${days} days`);
for (const [k, h] of hits) console.log(`${String(h.n).padStart(6)}  in ${h.sessions.size} conversations  ${k}`);
