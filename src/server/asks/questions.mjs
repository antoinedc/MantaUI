// An ask's question (spec 2026-12-26-asks §3.5): a card raised in its working conversation, or by any task of the ask (one the tracker started
// for an item filed there included), is one stored card that the working and the main conversation both show. Nothing is copied: these are reads over the card's link to its ask.
// A question the tracker holds on an item of the ask is no card: it is read from the tracker (`itemWaits`) and shown in the working conversation only.
import { createAskStore } from "./store.mjs";

/**
 * A card read for the asks list and for `answer`. Read strictly: a question store that can't be read throws, so it never looks like
 * "no question".
 */
export const strictCard = (taskQuestions) => async (id) => (await taskQuestions.read(id)).question;

/**
 * @param {object} deps
 * @param {object} deps.handle  the request store's `trackerHandle()`
 * @param {() => Promise<string[]>} deps.lineProjects  the projects with side chats on
 * @param {(sessionID: string) => {liveSessionId: string}} deps.thread
 * @param {(sessionID: string) => string} deps.mainOf  the main conversation behind a conversation
 * @param {(id: string) => Promise<object|null>} deps.card  one stored question card
 * @param {() => object[]} [deps.itemWaits]  the tracker's questions that wait for the user (`userWaits`), longest waiting first; throws when they can't be read
 */
export function createAskQuestions({ handle, lineProjects, thread, mainOf, card, itemWaits = () => [] }) {
  const store = createAskStore({ handle });
  const family = (id) => [id, ...store.mergedInto(id).flatMap((a) => family(a.id))];
  const cardsOf = (askId) =>
    family(askId).flatMap((id) => store.linksOfAsk(id)).filter((l) => l.kind === "card").sort((x, y) => x.at - y.at).map((l) => l.ref);
  const liveMain = (a) => thread(mainOf(a.home_session)).liveSessionId;
  /** Does the main conversation show this ask's cards? */
  const shown = (a) => !!a?.work_session && a.state !== "dropped";

  /** The ask's cards that wait for the user: one being answered has left the user's list. */
  async function openCards(askId) {
    const cards = [];
    for (const id of cardsOf(askId)) {
      const q = await card(id);
      if (q?.state === "open" && !q.delivering) cards.push(q);
    }
    return cards;
  }

  const liveWork = (a) => thread(a.work_session).liveSessionId;

  /** Ask id → the tracker's questions on items tied to it. Only an ask with its own conversation: that is where their card is. */
  function heldByAsk() {
    const out = new Map();
    for (const w of itemWaits()) {
      const askId = w.itemId ? store.link("item", w.itemId)?.ask_id : null;
      const a = askId ? store.survivor(askId) : null;
      if (shown(a)) out.set(a.id, [...(out.get(a.id) ?? []), w]);
    }
    return out;
  }

  /** Card id → how `sessionID` shows it: under the ask's `title` in its main conversation, as it was asked (null) in its working one. */
  async function shownIn(sessionID) {
    const out = new Map();
    for (const project of await lineProjects()) {
      for (const a of store.recentAsks(project, -1)) {
        if (!shown(a)) continue;
        const own = liveWork(a) === sessionID;
        if (!own && liveMain(a) !== sessionID) continue;
        for (const id of cardsOf(a.id)) out.set(id, { title: own ? null : a.title });
      }
    }
    return out;
  }

  /** The conversations that show this card for its ask: the working one and the main one. */
  async function shownBy(cardId) {
    const on = await lineProjects();
    if (!on.length) return [];
    const askId = store.link("card", cardId)?.ask_id;
    const a = askId ? store.survivor(askId) : null;
    return shown(a) && on.includes(a.project_slug) ? [liveWork(a), liveMain(a)] : [];
  }

  return { openCards, shownIn, shownBy, heldByAsk };
}
