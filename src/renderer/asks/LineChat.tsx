// What the transcript shows inside a line's conversation (docs/screens/asks) that the main one doesn't.
import type { ReactNode } from "react";
import { CardMount } from "../components/CardMount";
import { Linkified } from "../Linkified";
import { DisclosureChevron } from "../ToolGroup";
import { useGroupExpanded } from "../toolGroupExpansion";
import "./asks.css";

/** A folded row of a line's conversation: closed until pressed, and it stays as left while the list scrolls it away and back. */
function Fold({ slot, label, onPress, children }: { slot: string; label: ReactNode; onPress?: (opening: boolean) => void; children: ReactNode }) {
  const [open, toggle] = useGroupExpanded(slot);
  return (
    <>
      <button type="button" className="asks-step" aria-expanded={open} onClick={() => (onPress?.(!open), toggle())}>
        <DisclosureChevron open={open} />
        {label}
      </button>
      <CardMount show={open} k={slot}>
        {children}
      </CardMount>
    </>
  );
}

/** Manta's brief or a note of the box's: not the user's words, so never drawn as theirs. */
export function PassedOn({ messageId, text }: { messageId: string; text: string }) {
  return (
    <div data-message-id={messageId}>
      <Fold slot={`ask-passed:${messageId}`} label={<span>What Manta passed on</span>}>
        <div className="asks-ins">
          <p><Linkified text={text} paths /></p>
        </div>
      </Fold>
    </div>
  );
}

/** Under a message you wrote in the main conversation: back there, at that message. */
export function ShowInConversation({ from, onShow }: { from: { sessionId: string; messageId: string }; onShow: (from: { sessionId: string; messageId: string }) => void }) {
  return (
    <div className="asks-show">
      <button type="button" onClick={() => onShow(from)}>Show in the conversation</button>
    </div>
  );
}
