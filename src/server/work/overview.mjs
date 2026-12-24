// `work:overview` (iPhone app spec C6): what the lock screen card says, in Home's figures and Home's order. Nothing here counts or sorts anything of its own:
// the figures and the projects are `work:home`'s (statusReads.mjs), the order is the screen's (shared/homeOrder.mjs), Ready is the artifact book's list and the
// question is one of the decisions the pings read from Needs you.
import { orderProjects } from "../../shared/homeOrder.mjs";
import { decisionEntries } from "./pingReads.mjs";

export const OVERVIEW_MAX_BYTES = 3 * 1024;
export const OVERVIEW_MAX_NAMES = 8;
export const OVERVIEW_NAME_CHARS = 40;

const shortName = (name) => Array.from(name).slice(0, OVERVIEW_NAME_CHARS).join("");

/** A tap goes to the question that has waited longest (Home's first card), else to the newest Ready artifact (Home's first Ready row), else Home. */
function targetOf(needs, ready) {
  const [question] = decisionEntries(needs).filter((e) => e.cardKey).sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  if (question) return { kind: "question", id: question.cardKey };
  return ready.length ? { kind: "artifact", id: ready[0].id } : { kind: "home" };
}

/**
 * @param {{ home: import("../../shared/workTypes").WorkHome, needs: object, ready: Array<{ id: string }>, at: number }} input
 *   `home` is `work:home`'s answer, `needs` the Needs-you read, `ready` the Ready rows, newest first.
 * @returns {{ overview: object, quiet: boolean }} `quiet`: nothing is running, waiting or needs the person (the card leaves after 15 minutes of that).
 */
export function buildOverview({ home, needs, ready, at }) {
  const { facts } = home.box;
  const bySlug = new Map(home.projects.map((p) => [p.slug, p]));
  // quiet projects are not on the card
  const busy = orderProjects(home.projects).map((slug) => bySlug.get(slug)).filter((p) => p.status !== "quiet" || p.facts.ready > 0);
  const projects = busy.slice(0, OVERVIEW_MAX_NAMES).map((p) => ({ name: shortName(p.name), mark: p.facts.needs > 0 ? "needs" : p.facts.ready > 0 ? "ready" : null }));
  const overview = {
    v: 1, at, needs: home.box.needs, ready: home.box.ready, running: facts.running, finished: facts.finishedSinceLook,
    projects, more: busy.length - projects.length, target: targetOf(needs, ready),
  };
  // over the limit, names go from the end; the counts never do
  while (projects.length && Buffer.byteLength(JSON.stringify(overview)) > OVERVIEW_MAX_BYTES) {
    projects.pop();
    overview.more += 1;
  }
  const quiet = home.box.needs === 0 && facts.running === 0 && facts.queued === 0 && facts.launchable === 0 && facts.waits.length === 0;
  return { overview, quiet };
}

/**
 * @param {{ reads: { home: () => Promise<object> }, readNeeds: () => Promise<object>, readReady: () => Array<{ id: string }>, now?: () => number }} deps
 */
export function createOverview({ reads, readNeeds, readReady, now = Date.now }) {
  return {
    async read() {
      const [home, needs] = await Promise.all([reads.home(), readNeeds()]);
      return buildOverview({ home, needs, ready: readReady(), at: now() });
    },
  };
}
