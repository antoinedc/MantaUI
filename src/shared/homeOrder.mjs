// The order of Home's project cards. Shared by the screen (renderer/work/homeView.ts) and the box's lock screen overview (server/work/overview.mjs), so the
// two can't disagree. Pure.

/** How many hours ago the project's last finished run was, from its strip (0 = this hour); `null` when the strip is empty. Lower is more recent. */
function hoursSinceActive(strip) {
  const last = strip.reduce((at, n, i) => (n > 0 ? i : at), -1);
  return last < 0 ? null : strip.length - 1 - last;
}

/** A project with a wait other than "the box is busy" (a plan limit, the background budget, a task that couldn't start) is blocked, as `cardLine` reads it. */
const isBlocked = (p) => p.status === "blocked" || p.facts.waits.some((w) => w.kind !== "slots");

/** The importance tier of a project's card: 0 needs you, 1 failed, 2 blocked, 3 running, 4 recently active, 5 quiet. */
function importanceTier(p) {
  if (p.facts.needs > 0) return 0; // `needs` already counts the chats waiting for a permission
  if (p.facts.failedOpen > 0) return 1;
  if (isBlocked(p)) return 2;
  if (p.facts.running > 0) return 3;
  return hoursSinceActive(p.strip) != null ? 4 : 5;
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.slug.localeCompare(b.slug);

/**
 * The slugs of Home's project cards, most important first: what needs you, then what failed, then what is blocked, then what runs (more running first), then what finished something most
 * recently (the latest hour with a finished run in the 24-hour strip), then the quiet ones. Within a tier, and for any tie, by name. A snapshot: Home takes it when it opens and keeps it
 * (`applyProjectOrder`), so a live update changes a card's words, never its place.
 */
export function orderProjects(projects) {
  const rank = (p) => {
    const tier = importanceTier(p);
    // within a tier: running desc for the running tier, last activity (fewer hours ago first) for the recent tier; everything else is a tie
    const within = tier === 3 ? -p.facts.running : tier === 4 ? (hoursSinceActive(p.strip) ?? 0) : 0;
    return [tier, within];
  };
  return [...projects]
    .sort((a, b) => {
      const [ta, wa] = rank(a);
      const [tb, wb] = rank(b);
      return ta - tb || wa - wb || byName(a, b);
    })
    .map((p) => p.slug);
}
