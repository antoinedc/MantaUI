// What the transcript shows inside a line's conversation (docs/screens/asks) that the main one doesn't.
import "./asks.css";

/** Under a message you wrote in the main conversation: back there, at that message. */
export function ShowInConversation({ from, onShow }: { from: { sessionId: string; messageId: string }; onShow: (from: { sessionId: string; messageId: string }) => void }) {
  return (
    <div className="asks-show">
      <button type="button" onClick={() => onShow(from)}>Show in the conversation</button>
    </div>
  );
}
