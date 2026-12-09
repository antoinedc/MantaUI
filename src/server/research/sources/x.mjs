// x — searched through Exa's free hosted search scoped with `site:` (see research/reach.mjs).
import { exaSearch } from "../reach.mjs";

export function createX(kit) {
  return { id: "x", search: (query, { days } = {}) => exaSearch(kit.hop, query, "x", { deadlineAt: kit.deadline(), days, now: kit.now }) };
}
