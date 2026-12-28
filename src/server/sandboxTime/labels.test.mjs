// What a command counts as (spec 2026-12-28-sandbox-time-report.md, §2). The cases are the spec's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { labelOf } from "./labels.mjs";

const CASES = {
  tests: ["npm test","npm run test:server","pnpm --filter web test","yarn test --watch=false","bun test","npx vitest run a.test.ts","timeout 3600 npm test > log 2>&1; tail -5 log","node --import ./x.mjs --test src/a.test.mjs","pytest -q","python -m pytest tests","python -m unittest","uv run pytest","tox","go test ./...","cargo test --all","cargo nextest run","mvn -q verify","./gradlew test","./gradlew :app:check","bundle exec rspec","bin/rails test","rake test","swift test","xcodebuild -scheme App test","make test","just test","docker compose run --rm api npm test","dotnet test","composer test","vendor/bin/phpunit","ctest --output-on-failure","npm run build && npm test","sh -c 'npm run build && npm test'","CI=1 npm t","cd a && npx playwright test","deno test","npx turbo run test","for i in 1 2; do npm test; done"],
  builds:["npm run build","pnpm -r build","yarn build","next build","npx vite build","docker build -t x .","docker buildx bake","docker compose build","cargo build --release","go build ./...","mvn package","./gradlew assembleDebug","./gradlew build","swift build","xcodebuild -scheme App build","make","make all","cmake --build out","tsc -b","python -m build","dotnet build","npm run build:web","npm ci && npm run build","bundle exec rake build"],
  checks:["npm run typecheck","npx tsc --noEmit","eslint .","ruff check .","mypy src","cargo clippy","go vet ./...","rubocop","golangci-lint run","npm run lint","cd a && npx prettier --check ."],
  installs:["npm ci","pnpm install --frozen-lockfile","yarn","pip install -r r.txt","sudo apt-get -y install jq","bundle install","go mod download","uv sync","poetry install","brew install jq","cargo fetch","pod install"],
  git:["git status --short","git add -A && git commit -m 'fix vitest and npm test'","cd x && git diff | head","gh pr view 3","git push origin HEAD"],
  waiting:["sleep 60","sleep 590; git status","until grep -q done log; do sleep 5; done","for i in $(seq 9); do [ -f x ] && break; sleep 5; done; cat x","timeout 590 tail --pid=3 -f /dev/null"],
  commands:["ls -la","cat src/a.test.ts","grep -rn vitest package.json | head","sed -n 1,20p a.spec.ts","rg 'npm test' docs","node scripts/x.mjs","python3 - <<'E'\nprint('npm test')\nE","curl -s https://x.y","echo 'npm run build'","cat > a.test.ts <<'EOF'\nnpm test\nEOF","rm -rf build","./run.sh","terraform plan",""]};

test("all 109 cases of the spec are labelled as it says", () => {
  assert.equal(Object.values(CASES).flat().length, 109);
  const wrong = Object.entries(CASES).flatMap(([kind, commands]) => commands.filter((c) => labelOf(c) !== kind).map((c) => [kind, c, labelOf(c)]));
  assert.deepEqual(wrong, []);
});

test("a command the parser throws on, or a missing one, is just a command", () => {
  const broken = () => {
    throw new Error("cannot read this");
  };
  assert.equal(labelOf("npm test", broken), "commands");
  assert.equal(labelOf(undefined), "commands");
});
