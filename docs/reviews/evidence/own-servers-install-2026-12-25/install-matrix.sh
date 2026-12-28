#!/usr/bin/env bash
# Which installs work with only what an own server gives a task: the system's /usr/bin, and Node with npm, npx and corepack.
# Runs the steps of PREPARE (scripts/worker/server/workspace.mjs) as a normal user, WITHOUT the systemd walls.
#   install-matrix.sh <repo> <work folder>     needs: node on PATH, gcc/g++/make/python3 for the last row
set -uo pipefail
repo=$(realpath "$1"); B=$2; rm -rf "$B"; mkdir -p "$B/node" "$B/usr" "$B/tools"
for t in node npm npx corepack; do ln -s "$(readlink -f "$(command -v $t)")" "$B/node/$t"; done
for f in /usr/bin/*; do case ${f##*/} in *gcc*|*g++*|cc|c++|make|gmake|python*|cpp*|clang*|ld*|*-ld*|as|node|npm|npx|bun|bunx|pnpm|yarn) ;; *) ln -s "$f" "$B/usr/${f##*/}";; esac; done
for t in gcc g++ make cc c++ as ld ar python3; do p=$(command -v $t) && ln -s "$(readlink -f "$p")" "$B/tools/$t"; done
BUN='command -v bun >/dev/null || npm install -g --no-audit --no-fund --allow-scripts=bun --prefix "$HOME/.local" bun; bun install --frozen-lockfile'

inside() { env -i HOME="$H" PATH="$H/.local/bin:$B/usr:$B/node$MORE" LANG=C.UTF-8 ELECTRON_SKIP_BINARY_DOWNLOAD=1 "$@" </dev/null; }
# row <name> <install> <the agent's own command afterwards>
row() {
  H=$B/$1; mkdir -p "$H/.local/bin"; printf '%s' "$2" >"$B/$1.install"
  inside bash -c '(npm install -g --no-audit --no-fund --prefix "$HOME/.local" corepack && "$HOME/.local/bin/corepack" enable --install-directory "$HOME/.local/bin")' >"$B/$1.log" 2>&1
  inside bash -c "cd ~/project && timeout -k 10 600 bash -eo pipefail '$B/$1.install'" >>"$B/$1.log" 2>&1; local a=$?
  inside bash -c "cd ~/project && $3" >"$B/$1.after" 2>&1; local b=$?
  echo "$1 | install exit $a | then \`$3\` exit $b | $(grep -m1 -E 'command not found|^error:|Could not find any Python|not found: make' "$B/$1.log" | cut -c1-120)"
}
project() { # <name> <packageManager or ''> <command that writes the lock file>
  mkdir -p "$B/$1/project" "$B/locks"
  node -e 'const [f,pm]=process.argv.slice(1);require("fs").writeFileSync(f,JSON.stringify({name:"a",version:"1.0.0",...(pm?{packageManager:pm}:{}),scripts:{test:"node -e \"require(\\\"is-odd\\\")(3)||process.exit(1)\""},dependencies:{"is-odd":"3.0.1"}}))' "$B/$1/project/package.json" "$2"
  (cd "$B/$1/project" && HOME=$B/locks COREPACK_ENABLE_DOWNLOAD_PROMPT=0 bash -c "$3" >/dev/null 2>&1; rm -rf node_modules .yarn .pnp.*)
}
MORE=""
project npm "" "npm install --package-lock-only";                              row npm "npm ci" "npm test"
project pnpm-unpinned "" "npx -y pnpm@9.15.0 install --lockfile-only";         row pnpm-unpinned "pnpm install --frozen-lockfile" "pnpm test"
project pnpm-pinned pnpm@9.15.0 "npx -y pnpm@9.15.0 install --lockfile-only";  row pnpm-pinned "pnpm install --frozen-lockfile" "pnpm test"
project yarn1 "" "npx -y yarn@1.22.22 install";                                row yarn1 "yarn install --frozen-lockfile" "yarn test"
project yarn4 yarn@4.9.1 "npx -y corepack yarn install";                       row yarn4 "yarn install --frozen-lockfile" "yarn test"
project bun-today "" "npx -y bun install --lockfile-only";                     row bun-today "bun install --frozen-lockfile" "npm test"
project bun-proposed "" "npx -y bun install --lockfile-only";                  row bun-proposed "$BUN" "bun run test"
for r in this-repo-bun this-repo-npm this-repo-npm-with-compiler; do mkdir -p "$B/$r"; git clone -q --depth 1 "file://$repo" "$B/$r/project"; done
T="npm run test:file -- src/coordinator/runs/ownPlugin.test.mjs"
row this-repo-bun "$BUN" "$T"
row this-repo-npm "npm ci" "$T"
MORE=":$B/tools"; row this-repo-npm-with-compiler "npm ci" "$T"
echo "this repo, lock file last committed: $(git -C "$repo" log -1 --no-merges --relative --format= --name-only HEAD -- bun.lock package-lock.json)"
