// A made-up home shaped like a large real one, for the skill checks. Nothing in it is real.
//   node makehome.mjs <home> <outside folder>    (outside: a folder that is not under the home)
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SENT_THEN_SECRET = "made-up-later-secret-5f0c2a91";
export const PUBLIC_TEXT = "application/json"; // stands also in the OpenCode program
export const TOKEN = `ghp_${"a1B2".repeat(9)}`;

export function makeHome(home, outside) {
  const put = (path, data, mode = 0o644) => {
    const full = path.startsWith("/") ? path : join(home, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
    chmodSync(full, mode);
  };
  const link = (target, path) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    symlinkSync(target, join(home, path));
  };
  const skill = (folder, name, extra = "") => put(`${folder}/${name}/SKILL.md`, `---\nname: ${name}\ndescription: Made-up skill ${name}.\n---\nText of ${name}.\n${extra}`);
  const text = (kib) => randomBytes(kib * 768).toString("base64");
  const [config, agents, claude] = [".config/opencode/skills", ".agents/skills", ".claude/skills"];

  // one set of 20 skills of 40 files, a copy in each folder: 2,400 files + 60
  const set = Array.from({ length: 20 }, (_, s) => Array.from({ length: 40 }, () => text(2)));
  for (const folder of [config, agents, claude]) {
    set.forEach((files, s) => {
      skill(folder, `mk-set-${s}`);
      files.forEach((data, f) => put(`${folder}/mk-set-${s}/ref/part-${f}.txt`, data));
    });
  }
  // skills of their own; 90 executable files among them
  for (let s = 0; s < 30; s++) {
    skill(agents, `mk-own-${s}`);
    for (let f = 0; f < 3; f++) put(`${agents}/mk-own-${s}/bin/run-${f}.sh`, `#!/bin/sh\necho mk-own-${s}-${f}\n`, 0o755);
    for (let f = 0; f < 55; f++) put(`${agents}/mk-own-${s}/notes/n-${f}.md`, `note ${s} ${f}\n${text(1)}`);
  }
  // 13 skills that another folder links to
  for (let s = 0; s < 13; s++) link(join(home, agents, `mk-own-${s}`), `${claude}/mk-own-${s}`);
  put(`${config}/mk-set-0/a/b/c/d/e/f/g/h/i/j/deep.txt`, "ten folders down\n");
  put(`${claude}/mk-set-1/big.bin`, randomBytes(30 * 1048576));
  // a skill kept outside the home, linked in
  put(join(outside, "SKILL.md"), "---\nname: mk-outside-1\ndescription: Made-up skill kept elsewhere.\n---\nText.\n");
  for (let f = 0; f < 52; f++) put(join(outside, `shot-${f}.bin`), randomBytes(1048576));
  link(outside, `${claude}/mk-outside-1`);
  // what must not travel
  put(".ssh/id_made_up", "made-up-key-material-not-to-be-sent\n", 0o600);
  link(join(home, ".ssh"), `${claude}/mk-keys`);
  skill(claude, "mk-token-1");
  put(`${claude}/mk-token-1/login.md`, `token ${TOKEN}\n`);
  // public text saved as a secret, and a value that is saved as one later
  skill(claude, "mk-cloud-1", `Type ${PUBLIC_TEXT}.\n`);
  skill(claude, "mk-later-1");
  put(`${claude}/mk-later-1/value.md`, `it is ${SENT_THEN_SECRET}\n`);
  // 150 commands, some without `#!`
  for (let i = 0; i < 150; i++) put(`.local/bin/mk-cmd-${i}`, i % 10 ? `#!/bin/sh\necho mk-cmd-${i}\n` : `echo mk-cmd-${i}\n`, 0o755);
}

/** Run as a listing of the three folders under `$1`, links followed: mode bit, sha256 and name. Hidden files and node_modules apart. */
export const LISTING = `cd "$1" && for d in .config/opencode/skills .agents/skills .claude/skills; do [ -d "$d" ] && find -L "$d" -type f -not -path '*/.*' -not -path '*/node_modules/*' -print0; done | sort -z | while IFS= read -r -d '' f; do x=-; [ -x "$f" ] && x=x; printf '%s %s %s\\n' "$x" "$(sha256sum < "$f" | cut -c1-16)" "$f"; done`;

if (process.argv[1]?.endsWith("makehome.mjs")) makeHome(process.argv[2], process.argv[3]);
