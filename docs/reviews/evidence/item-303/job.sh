# fs-run.sh better-ui <worktree> docs/reviews/evidence/item-303/job.sh   (FSRUN_OUT=<dir> to get logs and screenshots)
set -x
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq && apt-get install -y -qq xvfb xdotool libgtk-3-0t64 libnss3 libasound2t64 libgbm1 xauth libxss1 libxtst6 libnotify4  || apt-get install -y -qq xvfb xdotool libgtk-3-0 libnss3 libasound2 libgbm1 xauth libxss1 libxtst6 libnotify4 | tail -5
node -v
npm ci --no-audit --no-fund 2>&1 | tail -3
V=$(node -p "require('./node_modules/electron/package.json').version"); curl -fsSL -o /tmp/e.zip "https://github.com/electron/electron/releases/download/v$V/electron-v$V-linux-x64.zip" && (command -v unzip >/dev/null || apt-get install -y -qq unzip >/dev/null) && mkdir -p node_modules/electron/dist && unzip -qo /tmp/e.zip -d node_modules/electron/dist  # electron/install.js leaves no binary under Node 26
npm run build 2>&1 | tail -3
E=node_modules/electron/dist/electron
ldd $E | grep "not found"; which xauth xvfb-run; ls -la $E
mkdir -p out
timeout 300 xvfb-run -a -s "-screen 0 1600x1000x24" $E --no-sandbox docs/reviews/evidence/item-303/probe.cjs 2>&1 | grep '^\[probe' | tee out/probe.txt
time timeout 3000 xvfb-run -a -s "-screen 0 1600x1000x24" $E --no-sandbox scripts/visual/wm-chrome-electron.cjs > out/full.txt 2>&1
grep -E "FAIL|CONTRAST|passed" out/full.txt
cp -r out-303 out/ ; mkdir -p out/shots; cp .visual-out/wm-chrome/chrome-contrast-project-*.png out/shots/
rm -rf out/main out/preload out/renderer
