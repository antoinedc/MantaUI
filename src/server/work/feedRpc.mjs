// The project feed's reads over /rpc (spec §6): `work:project`, `work:activity`, `work:item`. The same on desktop, web and iOS.
//
// Errors are class 1 (BET-1460): a WorkError carries a safe sentence and a status that rpc sends as is; anything else is logged here and the client
// gets one fixed sentence. `work:counts`, `work:home` and `work:looked` are not here (they are W3's).
import { WorkError } from "./feed.mjs";

const UNAVAILABLE = "Couldn't load this project's work. Try again";

/** @param {ReturnType<import('./feed.mjs').createWorkFeed> | null} feed  null when not wired (tests): the channels then answer 503. */
export function buildFeedHandlers(feed, { warn = console.warn } = {}) {
  const channel = (name, fn) => async (input) => {
    if (!feed) throw new WorkError("unavailable", UNAVAILABLE, 503);
    try { return await fn(feed, input && typeof input === "object" ? input : {}); }
    catch (e) {
      if (e instanceof WorkError) throw e;
      warn(`[work] ${name} failed:`, e?.code ?? e?.message ?? e);
      throw new WorkError("unavailable", UNAVAILABLE, 503);
    }
  };
  return {
    "work:project": channel("work:project", (f, i) => f.project(i)),
    "work:activity": channel("work:activity", (f, i) => f.activity(i)),
    "work:item": channel("work:item", (f, i) => f.item(i)),
  };
}
