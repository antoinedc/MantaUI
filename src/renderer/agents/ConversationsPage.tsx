// ===== The Conversations page (docs/screens/agents/conversations-combined-v2.html, "hub") =====
//
// Every conversation with every agent in one aligned table. Reached from the row under Fleet (no count on it). It opens on "Ongoing" —
// working, asking you, or done and not yet opened: the three sidebar dots, no new state — "All" is the other view. Agent filter chips,
// and a New conversation menu (who do you want to talk to). Every row opens its conversation in its window; every press ends visibly:
// a window opens, or a sentence says why not.

import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import { AgentBadge } from "../AgentBadge";
import { Button } from "../Button";
import { Dropdown, MenuItem } from "../MenuItem";
import { Segmented } from "../Segmented";
import { usePackageAgents } from "../packageAgents";
import { teamAgents } from "../teamView";
import { nowMs, useAgeTick } from "../clock";
import { conversationState, countByAgent, pageRows, isOngoing, type PageScope } from "../agentConversations";
import { AgentsHeader } from "./AgentsParts";
import { ConversationTable } from "./ConversationTable";
import { errText } from "./agentsView";
import { newConversation, openConversation } from "./conversationActions";
import { useAgentConversations } from "./useAgentConversations";
import { useConversationStatus } from "./useConversationStatus";

export function ConversationsPage() {
  const { agents } = usePackageAgents();
  const team = teamAgents(agents);
  const read = useAgentConversations({ lines: true });
  const statusOf = useConversationStatus();
  useAgeTick();
  const [scope, setScope] = useState<PageScope>("ongoing");
  const [agent, setAgent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const triggerRef = useRef<HTMLSpanElement>(null);

  const all = read.data ?? [];
  const stateOf = (c: { id: string }) => conversationState(statusOf(c.id));
  const scoped = pageRows(all, stateOf, scope, null);
  const rows = pageRows(all, stateOf, scope, agent);
  const counts = countByAgent(scoped);
  const ongoing = all.filter((c) => isOngoing(stateOf(c))).length;
  const chipAgents = team.filter((a) => counts[a.slug]);

  const run = async (what: string, fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(`Couldn't ${what}: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const body = (() => {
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
    if (rows.length === 0) {
      return scope === "ongoing" && !agent ? (
        <p className="m-0 py-6 text-center text-body text-text-faint" data-testid="conversations-empty">
          Nothing is ongoing: no agent is working, asking you, or done with something you haven't opened.{" "}
          <button type="button" onClick={() => setScope("all")} className="border-0 bg-transparent p-0 text-body text-accent-tx hover:underline">
            Show all {all.length} conversations
          </button>
        </p>
      ) : (
        <p className="m-0 py-6 text-center text-body text-text-faint" data-testid="conversations-empty">
          {agent ? "No conversation for this agent here. " : "No conversations yet. "}
          {agent && (
            <button type="button" onClick={() => setAgent(null)} className="border-0 bg-transparent p-0 text-body text-accent-tx hover:underline">
              Show all agents
            </button>
          )}
        </p>
      );
    }
    return (
      <ConversationTable
        rows={rows.map((r) => r.conversation)}
        agents={team}
        withAgent
        statusOf={statusOf}
        now={nowMs()}
        caption={scope === "ongoing" ? "Ongoing conversations with your agents" : "All conversations with your agents"}
        onOpen={(c) => void run("open that conversation", () => openConversation(c.slug, c.id))}
      />
    );
  })();

  return (
    <div className="manta-agents-pane flex h-full w-full flex-col bg-bg" data-screen="agents-conversations">
      <AgentsHeader
        right={
          <>
            <span ref={triggerRef} className="inline-flex">
              <Button tone="primary" loading={busy} onClick={() => setMenuOpen((v) => !v)} title="Start a new conversation with an agent">
                <Plus size={14} aria-hidden="true" />
                New conversation
              </Button>
            </span>
            <Dropdown open={menuOpen} onClose={() => setMenuOpen(false)} anchorRef={triggerRef} hook="manta-conversations-new-menu">
              <div className="px-2 pb-1 pt-1 text-meta font-semibold text-text-faint" role="presentation">
                Who do you want to talk to?
              </div>
              {team.map((a) => (
                <MenuItem
                  key={a.slug}
                  icon={<AgentBadge size="sm" agent={a} />}
                  onSelect={() => {
                    setMenuOpen(false);
                    void run(`start a conversation with ${a.name}`, () => newConversation(a.slug));
                  }}
                >
                  {a.name}
                </MenuItem>
              ))}
            </Dropdown>
          </>
        }
      >
        <h1 className="m-0 text-label font-semibold text-text">Conversations</h1>
      </AgentsHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex flex-col gap-4 px-6 py-8" style={{ maxWidth: 1000 }}>
          <div className="flex flex-wrap items-center gap-3">
            <Segmented<PageScope>
              label="Which conversations"
              value={scope}
              onChange={(v) => {
                setScope(v);
                setAgent(null);
              }}
              options={[
                { id: "ongoing", label: `Ongoing · ${ongoing}` },
                { id: "all", label: `All · ${all.length}` },
              ]}
            />
            {chipAgents.length > 0 && (
              <div role="group" aria-label="Filter by agent" className="flex flex-wrap items-center gap-2">
                <button type="button" aria-pressed={agent == null} onClick={() => setAgent(null)} className={CHIP}>
                  All agents
                </button>
                {chipAgents.map((a) => (
                  <button key={a.slug} type="button" aria-pressed={agent === a.slug} onClick={() => setAgent(a.slug)} className={CHIP}>
                    <AgentBadge size="rail" agent={a} />
                    {a.name} · {counts[a.slug]}
                  </button>
                ))}
              </div>
            )}
          </div>
          {error && (
            <div role="alert" className="break-words text-meta text-danger" data-testid="conversations-error">
              {error}
            </div>
          )}
          {read.refreshError && <div className="text-meta text-text-faint">Couldn't refresh just now; showing what was read earlier.</div>}
          {body}
          <p className="m-0 text-meta text-text-faint">Ongoing = working, asking you, or done and not yet opened (the blue, red and green sidebar dots). Everything else is under “All” and on each agent's profile.</p>
        </div>
      </div>
    </div>
  );
}

const CHIP =
  "inline-flex h-7 items-center gap-[6px] rounded-full border border-border bg-bg-soft px-[10px] text-meta text-text-muted " +
  "aria-pressed:border-transparent aria-pressed:bg-accent-bg aria-pressed:font-medium aria-pressed:text-accent-tx " +
  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent";
