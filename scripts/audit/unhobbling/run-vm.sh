#!/usr/bin/env bash
# Run the TASK half of the eval on a disposable Freestyle VM; <output-dir>/out/tasks.json comes back to the box, where
# `eval.mjs --judge-tasks` scores it. Usage: bash run-vm.sh <output-dir> [extra eval.mjs flags, e.g. --only R1 --repeats 1]
# Secret arguments are file paths; the CLI uploads them into a root-only directory.
set -euo pipefail
umask 077
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
out=${1:?provide an output directory}
shift
extra=$*
mkdir -p "$out"
out=$(realpath "$out")
scratch=$(mktemp -d "${FSRUN_TMPDIR:-/tmp}/unhobbling.XXXXXX")
export PATH="$HOME/.local/bin:$PATH"
secrets=${EVAL_LOCAL_KEY_DIR:-"$HOME/.manta-secrets"}
export FREESTYLE_API_KEY="$(tr -d '\r\n' < "$secrets/FREESTYLE_API_TOKEN")"
slug="dev-manta-unhobbling-$(date +%s)-$$"
cleanup() {
  if freestyle vm delete "$slug" >/dev/null 2>&1 || freestyle vm delete "$slug" >/dev/null 2>&1; then
    echo "Cleaned up $slug"
  else
    echo "Could not confirm cleanup of $slug" >&2
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
echo "VM: $slug; eval commit: $(git -C "$root" rev-parse --short HEAD)"
git -C "$root" archive HEAD | gzip > "$scratch/tree.tgz"
# the root AGENTS.md the split replaces (the `baseline` of --variants baseline,agents-split), as it was in the commit the split map names
base_ref=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sourceRef)' "$root/scripts/audit/unhobbling/agents-split.map.json")
git -C "$root" show "$base_ref:AGENTS.md" > "$scratch/AGENTS.baseline.md"
freestyle vm create --snapshot-id freestyle/ubuntu-lg --slug "$slug" --no-ssh --idle-timeout-seconds 900 \
  --metadata purpose=dev-build --metadata project=manta >/dev/null
freestyle vm scp "$scratch/tree.tgz" "$slug:/root/tree.tgz" >/dev/null
freestyle vm scp "$scratch/AGENTS.baseline.md" "$slug:/root/AGENTS.baseline.md" >/dev/null
cat > "$scratch/setup.sh" <<'SETUP'
set -euo pipefail
mkdir -p /work/out
install -d -m 700 /root/eval-keys
cd /work
tar xzf /root/tree.tgz
git init -q
# task worktrees are handed to the unprivileged user; the runner's own git calls run as root
git config --system --add safe.directory '*'
mapfile -t fixes < <(node -e 'for(const row of require("fs").readFileSync("scripts/audit/unhobbling/tasks.jsonl","utf8").trim().split("\n")){const {sha}=JSON.parse(row); if(sha) console.log(sha)}')
git fetch -q --depth=2 https://github.com/antoinedc/MantaUI.git "${fixes[@]}"
# the whole tree is the harness commit: recall tasks start from it (HEAD), and `git worktree add` of a fix's parent still works
git add -A
git -c user.email=eval@example.invalid -c user.name=Eval commit -q --allow-empty -m harness
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund > /work/out/npm.log 2>&1
node scripts/release/stage-opencode.mjs --arch x64 --dest /opt/eval
cat > /opt/eval/serve <<'SERVE'
#!/usr/bin/env bash
set -euo pipefail
chown -R nobody:nogroup "${HOME%/home}"
exec setpriv --reuid=nobody --regid=nogroup --clear-groups --no-new-privs /opt/eval/vendor/opencode/opencode "$@"
SERVE
cat >/opt/eval/prepare <<'PREPARE'
#!/usr/bin/env bash
exec chown -R nobody:nogroup "$1"
PREPARE
chmod 755 /opt/eval/serve /opt/eval/prepare
SETUP
freestyle vm scp "$scratch/setup.sh" "$slug:/root/setup.sh" >/dev/null
freestyle vm exec "$slug" --linux-user root --timeout-ms 300000 -- bash /root/setup.sh
freestyle vm fs write "$slug" /root/eval-keys/ANTHROPIC_API_KEY "$secrets/ANTHROPIC_API_KEY" >/dev/null
cat > "$scratch/run.sh" <<RUN
set -euo pipefail
cd /work
chmod 600 /root/eval-keys/*
export EVAL_BASELINE_AGENTS=/root/AGENTS.baseline.md EVAL_KEY_DIR=/root/eval-keys EVAL_OPENCODE_BIN=/opt/eval/serve EVAL_PREPARE_DIR=/opt/eval/prepare
node scripts/audit/unhobbling/eval.mjs --run $extra --preflight --model anthropic/claude-sonnet-5-5 --repeats 3 --max-usd 40 --out out/tasks.json 2>&1 | tee out/run.log
RUN
freestyle vm scp "$scratch/run.sh" "$slug:/root/run.sh" >/dev/null
rc=0
freestyle vm exec "$slug" --linux-user root --timeout-ms 9000000 -- bash /root/run.sh || rc=$?
freestyle vm scp "$slug:/work/out" "$out" >/dev/null
exit "$rc"
