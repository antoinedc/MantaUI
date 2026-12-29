#!/usr/bin/env bash
# Standalone OpenCode V1 install of the tools that share their implementation
# with the V2 pack. Does not install a V2 plugin or restart anything.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
config=${1:?usage: install-shared-tools.sh OPENCODE_CONFIG_DIR}
shared=opencode-plugins-v2/manta
mkdir -p "$config/tools" "$config/$shared/tools" "$config/$shared/lib"
cp "$here/../$shared/lib/"{requestFields,schema,server,types}.ts "$config/$shared/lib/"
cp "$here/../$shared/tools/"{box-read,delegate,forge-rules,model-list,send-file,serve-page}.ts "$config/$shared/tools/"
cp "$here/"{box-read,delegate,forge-rules,model-list,send-file,serve-page,request-fields}.ts "$config/tools/"
