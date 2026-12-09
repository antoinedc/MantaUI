// The built-in search adapters, one module per source. Each `create<Source>(kit)` returns `{ id, search(query, ctx) → { results, status?, note? } }`
// and owns its own throttle / state. `kit` is the engine's small toolbox (research.mjs): every network call an adapter makes goes through
// `kit.hop` (or `getResponse` / `getJson` on top of it), the one chokepoint that runs the outside-query check.
import { createHn } from "./hn.mjs";
import { createArxiv } from "./arxiv.mjs";
import { createGithub } from "./github.mjs";
import { createPackages } from "./packages.mjs";
import { createStackOverflow } from "./stackoverflow.mjs";
import { createReddit } from "./reddit.mjs";
import { createX } from "./x.mjs";
import { createPolymarket } from "./polymarket.mjs";
import { createYoutube } from "./youtube.mjs";
import { createBluesky } from "./bluesky.mjs";

const FACTORIES = [createHn, createArxiv, createGithub, createPackages, createStackOverflow, createReddit, createX, createPolymarket, createYoutube, createBluesky];

/** `Map<id, source>` of every built-in search adapter. */
export function createBuiltinSources(kit) {
  return new Map(FACTORIES.map((create) => create(kit)).map((s) => [s.id, s]));
}
