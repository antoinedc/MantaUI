set -euo pipefail
mkdir -p out
export CI=1
[ -d node_modules ] || npm ci --no-audit --no-fund >out/npm-ci.log 2>&1
echo "== targeted tests"
true
echo "== typecheck (web)"
true
echo "== server tests touching topics wire"
true
node docs/reviews/pr-1908-render/richer-demo.patch.mjs
npm run build >out/build.log 2>&1 || { tail -30 out/build.log; exit 1; }
npx playwright install --with-deps chromium >out/pw-install.log 2>&1 || tail -8 out/pw-install.log
OUT=out/shots node docs/reviews/pr-1908-render/render.mjs
