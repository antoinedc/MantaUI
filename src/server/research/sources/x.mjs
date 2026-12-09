// x — searched through Exa's free hosted search scoped with `site:` (see research/reach.mjs).
import { exaSearch } from "../reach.mjs";

export function createX(kit) {
  return {
    id: "x",
    async search(query, { days } = {}) {
      const found = await exaSearch(kit.hop, query, "x", { deadlineAt: kit.deadline(), days, now: kit.now });
      return { ...found, results: found.results.map(({ author, text, ...result }) => result) };
    },
  };
}
