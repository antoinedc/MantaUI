#!/usr/bin/env bash
# Turns a fresh Freestyle machine into a project's task-machine image. Run as root by src/coordinator/machines/snapshot.mjs,
# with the files beside it in $IN: release.tgz, project.bundle, setup.sh (the recipe's install command), system.sh
# (its root step, only when it has one), manta-worker.service.
# Env: NODE_VERSION, BASE_REF (the bundle's ref), BRANCH.
# Nothing secret is ever put here, and neither the worker nor the engine is started.
set -euo pipefail
: "${NODE_VERSION:?}" "${BASE_REF:?}" "${BRANCH:?}"
IN=${IN:-/root/manta-in}
U=manta-worker
H=/home/$U

# pinned Node, checked against the published sum
f=node-v$NODE_VERSION-linux-x64.tar.xz
cd /tmp
# a machine that has only just started may have no DNS or network for a short while. (To files: a retry into a pipe repeats data.)
fetch() { curl -fsSL --retry 8 --retry-delay 2 --retry-all-errors --connect-timeout 10 -o "$1" "https://nodejs.org/dist/v$NODE_VERSION/$1"; }
fetch "$f"
fetch SHASUMS256.txt
grep " $f\$" SHASUMS256.txt | sha256sum -c -
mkdir -p /opt/node
tar -xJf "$f" -C /opt/node --strip-components=1
rm "$f"
ln -sf /opt/node/bin/* /usr/local/bin/
# pnpm and yarn projects (Node 25 and later don't ship corepack)
[ -x /opt/node/bin/corepack ] || npm install -g --no-audit --no-fund corepack
PATH=/opt/node/bin:$PATH corepack enable --install-directory /usr/local/bin

# this box's release, and the pinned OpenCode it names
mkdir -p /opt/manta
tar -xzf "$IN/release.tgz" -C /opt/manta
(cd /opt/manta && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
bin=$(node /opt/manta/scripts/opencode-v2/fetch-binary.mjs | tail -n 1)
install -D -m 755 "$bin" /opt/opencode/opencode
rm -rf /root/.cache /root/.npm
chmod -R a+rX /opt/manta /opt/opencode

# the worker's own user: no sudo, no docker group
id "$U" >/dev/null 2>&1 || useradd -m -s /bin/bash "$U"
install -d -o "$U" -g "$U" "$H/.config" "$H/.config/opencode" "$H/.config/opencode/plugins" "$H/.claude"
cp -r /opt/manta/docs/opencode-plugins-v2/. "$H/.config/opencode/plugins/"
# NOT a login: the Claude add-on only sends requests when a file like this exists; the edge replaces the header
printf '%s' '{"claudeAiOauth":{"accessToken":"placeholder-replaced-at-the-edge","refreshToken":"placeholder","expiresAt":4102444800000,"scopes":["user:inference"],"subscriptionType":"max"}}' >"$H/.claude/.credentials.json"
chown -R "$U:$U" "$H/.config" "$H/.claude"

# the recipe's root step, then what it wrote for the tasks: NAME=value lines, never sourced (a value may hold `&` or `$`)
install -m 644 /dev/null /etc/manta-worker.env
if [ -f "$IN/system.sh" ]; then
  (cd /root && bash -eo pipefail "$IN/system.sh")
fi
env_lines=$(sed -E '/^[[:space:]]*(#|$)/d' /etc/manta-worker.env)
recipe_env=()
[ -z "$env_lines" ] || mapfile -t recipe_env <<<"$env_lines"

# the project: cloned from the bundle, its remote leading nowhere
as_user() { runuser -u "$U" -- env HOME="$H" PATH="/usr/local/bin:/usr/bin:/bin" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 ELECTRON_SKIP_BINARY_DOWNLOAD=1 "$@"; }
chmod 755 "$IN"
chmod 644 "$IN/project.bundle" "$IN/setup.sh"
# the user's own commands: their programs, and what npm installs
if [ -f "$IN/commands.sh" ]; then
  mkdir -p "$IN/commands"
  chmod -R a+rX "$IN/commands.sh" "$IN/commands"
  as_user env "${recipe_env[@]}" bash "$IN/commands.sh" "$IN/commands"
fi
chmod 711 /root
as_user git config --global user.name "Manta worker"
as_user git config --global user.email worker@manta.invalid
as_user git init -q "$H/project"
as_user git -C "$H/project" fetch -q "$IN/project.bundle" "+$BASE_REF:refs/remotes/origin/$BRANCH"
as_user git -C "$H/project" checkout -q -B "$BRANCH" "refs/remotes/origin/$BRANCH"
as_user git -C "$H/project" remote add origin manta-no-remote:
as_user env "${recipe_env[@]}" bash -c "cd '$H/project' && bash -eo pipefail '$IN/setup.sh'"
# an install may rewrite files git tracks: left like that, they would stop a task's checkout
as_user git -C "$H/project" reset -q --hard
# so that a task doesn't install again
as_user node /opt/manta/scripts/worker/snapshot/record-setup.mjs /opt/manta "$H/project" "$IN/setup.sh"
chmod 700 /root

# the box's home and project folder, by the same names; and what its user may do (Docker, sudo), this one-task machine's user may too
if [ -f "$IN/box.json" ]; then
  box() { node -e 'const v = require(process.argv[1])[process.argv[2]]; process.stdout.write(v === true ? "1" : v || "")' "$IN/box.json" "$1"; }
  # a path that is already there is never replaced
  lead() { if [ -n "$1" ] && [ ! -e "$1" ] && [ ! -L "$1" ]; then "${@:3}" mkdir -p "$(dirname "$1")" && "${@:3}" ln -s "$2" "$1"; fi; }
  lead "$(box home)" "$H"
  project=$(box project)
  case "$project" in
    "$(box home)"/*) lead "$H/${project#"$(box home)"/}" "$H/project" runuser -u "$U" -- ;;
    *) lead "$project" "$H/project" ;;
  esac
  if [ "$(box docker)" = 1 ]; then
    groupadd -f docker
    usermod -aG docker "$U"
  fi
  if [ "$(box sudo)" = 1 ]; then
    command -v sudo >/dev/null || (apt-get update -q && apt-get install -yq sudo)
    echo "$U ALL=(ALL) NOPASSWD:ALL" >/etc/sudoers.d/manta-worker
    chmod 440 /etc/sudoers.d/manta-worker
    mkdir -p /etc/systemd/system/manta-worker.service.d
    printf '%s\n' '[Service]' 'NoNewPrivileges=false' >/etc/systemd/system/manta-worker.service.d/sudo.conf
  fi
fi

install -m 644 "$IN/manta-worker.service" /etc/systemd/system/manta-worker.service
systemctl daemon-reload
rm -rf "$IN" /tmp/*
: >/etc/machine-id
sync
