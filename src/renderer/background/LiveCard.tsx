// The live progress card (consolidated work, phase 4b; mockup-r4 `liveCard`). One card per repeating check-in: what is watched, the latest
// status in one line, "checked 14:30 · next 15:00", and the earlier check-ins folded (a native <details>, closed). It is the only control
// the card has. A check-in that needs the founder shows the red "?" the chips use; an ended card shows its final status and no next time.
//
// ONE COPY: the box posts a `live-card` message each time the card moves to the end of the chat, and the card is drawn only at the
// message that is its CURRENT anchor (`messageId`); older anchors draw nothing (and the transcript drops their rows, see
// hideStaleLiveCardMessages). A check-in with no news changes the card in place (its time), nothing is posted.
//
// A status change is said aloud once through ONE polite live region per chat (LiveCardAnnouncer), not by each card: a card that moves
// to a new message is a new element, which a live region of its own would never announce.

import { memo, useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { LiveCard } from "../../shared/topicsWire";
import { nowMs, useClockTick } from "../clock";
import { TopicDot } from "../topics/TopicDot";
import { checkLine, historyTitle, rangeLabel } from "./model";
import { useLiveCardById, useLiveCardsEntry } from "./liveCardsStore";
import "../topics/topics.css";
import "./background.css";

/** The relative labels ("today", "yesterday") only change across midnight; the clock still ticks once a minute, never faster. */
const CARD_TICK_MS = 60_000;

export const LiveCardView = memo(function LiveCardView({ card }: { card: LiveCard }) {
  useClockTick(CARD_TICK_MS);
  const now = nowMs();
  const ended = card.endedAt != null;
  const dot = ended ? "done" : card.needsYou ? "waiting" : "inProgress";
  return (
    <section
      className="manta-live"
      aria-label={`Check-ins: ${card.watched}`}
      data-testid="live-card"
      data-card-id={card.id}
      data-needs-you={card.needsYou && !ended ? "true" : undefined}
      data-ended={ended ? "true" : undefined}
    >
      <div className="lh">
        <TopicDot status={dot} />
        <b>Check-ins</b>
        <span className="min-w-0 truncate" title={card.watched}>
          · {card.watched}
        </span>
      </div>
      <p className="ls" data-testid="live-card-status">
        {card.needsYou && !ended && (
          <>
            <span className="q" aria-hidden="true">
              ?
            </span>
            <span className="sr-only">Needs you: </span>
          </>
        )}
        {card.status}
      </p>
      <p className="lt" data-testid="live-card-times">
        {checkLine(card, now)}
      </p>
      {card.history.length > 0 && (
        <details className="manta-topic-work manta-live-hist" data-testid="live-card-history">
          <summary data-testid="live-card-history-summary">
            <ChevronRight size={11} aria-hidden="true" />
            <span>{historyTitle(card.history.length)}</span>
          </summary>
          <ul className="hl" aria-label="Earlier check-ins">
            {card.history.map((h) => (
              <li key={`${h.from}-${h.to}`} data-testid="live-card-history-row">
                <span className="tm">{rangeLabel(h, now)}</span>
                <span>{h.status}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
});

/** What a `live-card` part draws: the card, if this message is its current anchor; nothing otherwise (one copy). */
export function LiveCardAtPart({ part }: { part: { cardId: string; messageID: string } }) {
  const card = useLiveCardById(part.cardId);
  if (!card || card.messageId !== part.messageID) return null;
  return <LiveCardView card={card} />;
}

/**
 * The chat's one polite live region. It says a card's new status once, only while this chat is the one on screen: an announcement that
 * arrives while the chat is in the background is dropped (it would be spoken out of context), and the sentence is cleared after a while
 * so it can't be read later as if it were new.
 */
const ANNOUNCEMENT_TTL_MS = 10_000;
export function LiveCardAnnouncer({ sessionId, active }: { sessionId: string; active: boolean }) {
  const { announcement, byId } = useLiveCardsEntry(sessionId);
  const seen = useRef(announcement?.seq ?? 0);
  const [text, setText] = useState("");
  useEffect(() => {
    if (!announcement || announcement.seq === seen.current) return;
    seen.current = announcement.seq;
    if (active) setText(announcement.text);
  }, [announcement, active]);
  useEffect(() => {
    if (!text) return;
    const t = setTimeout(() => setText(""), ANNOUNCEMENT_TTL_MS);
    return () => clearTimeout(t);
  }, [text]);
  // Only a chat that has a card has the region: a chat with none (every chat on a box without live cards) draws exactly what it always drew.
  if (byId.size === 0 && !text) return null;
  return (
    <p className="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="live-card-announcer">
      {text}
    </p>
  );
}
