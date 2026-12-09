// reddit — searched through Exa's free hosted search scoped with `site:` (reddit.com blocks data-centre requests; see research/reach.mjs).
import { exaSearch } from "../reach.mjs";

export function createReddit(kit) {
  return { id: "reddit", search: (query, { days } = {}) => exaSearch(kit.hop, query, "reddit", { deadlineAt: kit.deadline(), days, now: kit.now }) };
}
