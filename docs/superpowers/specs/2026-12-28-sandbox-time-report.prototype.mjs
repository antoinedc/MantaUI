// Prototype behind 2026-12-28-sandbox-time-report.md: the label rules and the step folding, as measured. Not product code.
// `label` reads one command; `steps` folds the slices [from, to, label, command] of a task. `CASES` are the label tests.
import { forEachChild, parse } from "unbash";
const W = String.raw;
const RUNNER = "(?:npm|pnpm|yarn|bun|npx|node|deno|nx|turbo|lerna|rush|make|just|task|rake|rails|bundle|mage|go|cargo|dotnet|mvnw?|gradlew?|sbt|mix|swift|xcodebuild|zig|bazel|docker|podman|composer|php|flutter|dart|cmake|python3?|uv|poetry|next|vite|astro|expo)";
const PASSIVE = new Set("[ [[ awk cat cd chmod cp cut date df diff du echo export file find grep head jq kill less ln ls mkdir mv pgrep pkill printf ps pwd rg rm sed sort stat tail tee test touch tr true uniq wc which".split(" "));
const GIT = new Set(["git", "gh", "glab"]);
const RULES = [
  ["tests", new RegExp(W`\b(vitest|jest|mocha|cypress run|playwright test|pytest|tox|nox|unittest|rspec|phpunit|ctest|nextest)\b|\s--test\b|\b${RUNNER}\b.*?[\s:](tests?|e2e)\b|\btest:[\w:-]+|\S[._](test|spec)\.\w+|\S_test\.\w+|\b(npm|pnpm|yarn) t\b|\b(gradlew?|mvnw?)\b.*\b(check|verify)\b`)],
  ["builds", new RegExp(W`\b${RUNNER}\b.*?[\s:](build|bake|assemble\w*|package|archive|compile)\b|\bbuild:[\w:-]+|\btsc\b.*\s(-b|--build)\b|\bcmake --build\b|^(\S*\/)?(make|ninja|webpack|rollup|esbuild|gcc|g\+\+|clang|rustc|javac)\b`)],
  ["checks", /\btype-?check\b|\btsc\b|\blint\w*\b|\b(eslint|biome|prettier|mypy|pyright|ruff|flake8|black|pylint|rubocop|golangci-lint|gofmt|shellcheck|swiftlint|swiftformat|ktlint)\b|\bcargo (check|clippy|fmt)\b|\bgo vet\b|\b(npm|pnpm|yarn|bun) (run )?check\b/],
  ["installs", /\b(npm|pnpm|yarn|bun) (ci|i|install|add)\b|^yarn$|\b(playwright|pip3?|gem|bundle|brew|go|cargo|poetry|pod|composer|rustup) install\b|\b(apt|apt-get|dnf|yum|apk) (-\S+ )*(install|add|update)\b|\buv (sync|pip install|add)\b|\bgo mod download\b|\bcargo fetch\b/],
];
export function label(command) {
  const ran = []; let loop = false;
  const visit = (node) => {
    if (node.type === "While" || node.type === "For" || node.type==="Until" || node.type==="ArithmeticFor") loop = true;
    if (node.type === "Command" && node.name) ran.push([node.name.value ?? node.name.text, ...node.suffix.filter((w) => w.type === "Word").map((w) => w.value ?? w.text)]);
    forEachChild(node, visit);
  };
  visit(parse(command));
  const text = ran.filter(([n]) => !PASSIVE.has(n) && !GIT.has(n)).map((w) => w.join(" "));
  for (const [name, rule] of RULES) if (text.some((x) => rule.test(x))) return name;
  if (ran.some(([n, a]) => (n === "sleep" && (loop || !(parseFloat(a) < 10))) || (n === "tail" && a?.startsWith("--pid")) || (n==="timeout"&&/tail --pid/.test(text.join("\n"))))) return "waiting";
  return ran.some(([n]) => GIT.has(n)) ? "git" : "commands";
}
export function steps(seg){
 const active=seg.reduce((n,x)=>n+(x[2]==="pause"?0:x[1]-x[0]),0),min=Math.max(6e4,active*.02);
 const rows=[]; const isOwn=x=>x[2]==="pause"||(!["model","between"].includes(x[2])&&x[1]-x[0]>=min);
 for(const x of seg){const [s,e,k]=x;const l=rows.at(-1);
  if(isOwn(x)){const p=rows.at(-2); if(k!=="pause"&&l?.k===k){l.e=e;l.n++} else if(k!=="pause"&&l?.k==="model"&&p?.k===k&&l.e-l.s<6e4){rows.pop();p.e=e;p.n++} else rows.push({s,e,k,n:1});}
  else{const r=l?.k==="model"?l:(rows.push({s,e:s,k:"model",n:1,parts:{}}),rows.at(-1));r.e=e;if(!["model","between"].includes(k))r.parts[k]=(r.parts[k]??0)+e-s}}
 for(const r of rows)if(r.parts)r.parts=Object.fromEntries(Object.entries(r.parts).filter(([,v])=>v>=2e4));
 return rows.filter((r) => r.k !== "model" || r.e - r.s >= 3e4);}
export const CASES = {tests:["npm test","npm run test:server","pnpm --filter web test","yarn test --watch=false","bun test","npx vitest run a.test.ts","timeout 3600 npm test > log 2>&1; tail -5 log","node --import ./x.mjs --test src/a.test.mjs","pytest -q","python -m pytest tests","python -m unittest","uv run pytest","tox","go test ./...","cargo test --all","cargo nextest run","mvn -q verify","./gradlew test","./gradlew :app:check","bundle exec rspec","bin/rails test","rake test","swift test","xcodebuild -scheme App test","make test","just test","docker compose run --rm api npm test","dotnet test","composer test","vendor/bin/phpunit","ctest --output-on-failure","npm run build && npm test","sh -c 'npm run build && npm test'","CI=1 npm t","cd a && npx playwright test","deno test","npx turbo run test","for i in 1 2; do npm test; done"],
builds:["npm run build","pnpm -r build","yarn build","next build","npx vite build","docker build -t x .","docker buildx bake","docker compose build","cargo build --release","go build ./...","mvn package","./gradlew assembleDebug","./gradlew build","swift build","xcodebuild -scheme App build","make","make all","cmake --build out","tsc -b","python -m build","dotnet build","npm run build:web","npm ci && npm run build","bundle exec rake build"],
checks:["npm run typecheck","npx tsc --noEmit","eslint .","ruff check .","mypy src","cargo clippy","go vet ./...","rubocop","golangci-lint run","npm run lint","cd a && npx prettier --check ."],
installs:["npm ci","pnpm install --frozen-lockfile","yarn","pip install -r r.txt","sudo apt-get -y install jq","bundle install","go mod download","uv sync","poetry install","brew install jq","cargo fetch","pod install"],
git:["git status --short","git add -A && git commit -m 'fix vitest and npm test'","cd x && git diff | head","gh pr view 3","git push origin HEAD"],
waiting:["sleep 60","sleep 590; git status","until grep -q done log; do sleep 5; done","for i in $(seq 9); do [ -f x ] && break; sleep 5; done; cat x","timeout 590 tail --pid=3 -f /dev/null"],
commands:["ls -la","cat src/a.test.ts","grep -rn vitest package.json | head","sed -n 1,20p a.spec.ts","rg 'npm test' docs","node scripts/x.mjs","python3 - <<'E'\nprint('npm test')\nE","curl -s https://x.y","echo 'npm run build'","cat > a.test.ts <<'EOF'\nnpm test\nEOF","rm -rf build","./run.sh","terraform plan",""]};
