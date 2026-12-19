// The profile's Conversations tab: every existing conversation with this agent, newest first, in an aligned table (a dot column).
// This is where they are read now: the sidebar no longer lists them and there is no way to start another from here.
// `readOnly` (the new shell's Past conversations): the rows only list them. Opening one would put it in a window with a composer, which is continuing it; new work reaches the agent through Manta.

import { useState } from "react";
import { nowMs, useAgeTick } from "../clock";
import { Button } from "../Button";
import { conversationsOf } from "../agentConversations";
import { ConversationTable, type ConversationAgent } from "./ConversationTable";
import { errText } from "./agentsView";
import { openConversation } from "./conversationActions";
import { useAgentConversations } from "./useAgentConversations";
import { useConversationStatus } from "./useConversationStatus";

export function AgentConversationsTab({ agent, readOnly = false }: { agent: ConversationAgent; readOnly?: boolean }) {
  const read = useAgentConversations({ lines: true });
  const statusOf = useConversationStatus();
  useAgeTick();
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  if (read.unsupported) return <p className="m-0 text-label text-text-faint">Update the box to list conversations.</p>;
  if (!read.data && read.error) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-label">
        <span role="alert" className="break-words text-danger">
          Couldn't load the conversations: {read.error}
        </span>
        <Button tone="default" onClick={() => void read.reload()}>
          Try again
        </Button>
      </div>
    );
  }
  if (!read.data) return <p className="m-0 text-label text-text-faint">Loading…</p>;

  const list = conversationsOf(read.data, agent.slug);
  const open = async (id: string) => {
    if (opening) return;
    setOpening(true);
    setError(null);
    try {
      await openConversation(agent.slug, id);
    } catch (e) {
      setError(`Couldn't open that conversation: ${errText(e)}`);
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="flex flex-col gap-3" data-testid="agent-conversations-tab">
      <p className="m-0 text-meta text-text-faint">Newest first. Workspace = where the tasks started from that conversation ran.</p>
      {error && (
        <div role="alert" className="break-words text-meta text-danger" data-testid="agent-conversations-error">
          {error}
        </div>
      )}
      {list.length === 0 ? (
        <p className="m-0 py-4 text-center text-body text-text-faint">No conversations.</p>
      ) : (
        <ConversationTable rows={list} agent={agent} statusOf={statusOf} now={nowMs()} caption={`Conversations with ${agent.name}`} onOpen={readOnly ? undefined : (c) => void open(c.id)} />
      )}
    </div>
  );
}
