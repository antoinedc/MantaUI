// Team (UI build plan row 19; round 6 §3, round 7, mockup `#team`): "Waiting for your click" (only while a proposal waits), then one row per agent with its Update link. No subheader under the
// title (round 6 removed it). "New agent" and every "Update" open Manta's conversation with the words typed and nothing sent (work/updateAgent.ts).
//
// Reads: the agent list (packageAgents), the Needs-you read the App already keeps (the pending proposals), the Fleet's running tasks (the "Now" column, also the App's) and the project names.
// A read that has not answered, or that this box doesn't have, leaves out only what it feeds. A control whose action isn't there is not drawn.

import { useState } from "react";
import type { AgentChange, FleetTasks, NeedsYou } from "../../shared/types";
import { AgentBadge } from "../AgentBadge";
import { AgentChangeView } from "../AgentChangeCard";
import type { AgentsRead } from "../agents/useAgentsRead";
import { useAgentsRead } from "../agents/useAgentsRead";
import { useModelCatalog } from "../modelCatalog";
import { usePackageAgents } from "../packageAgents";
import { openFailure, openManta } from "../shell/openProject";
import { WmNavButton } from "../shell/WmNarrow";
import { useStore } from "../store";
import { Sheet } from "./Sheet";
import { StatusLogo } from "./StatusLogo";
import { NEW_AGENT_PROMPT, proposalRows, teamRows, updatePrompt } from "./teamRows";
import { openMantaWith, useLeadSlug } from "./updateAgent";
import { WmScroll } from "./WmGlass";

export function TeamPage({ needs, tasks, onOpenAgent, onOpenMenu, menuOpen = false }: {
  needs: AgentsRead<NeedsYou>;
  tasks: AgentsRead<FleetTasks>;
  onOpenAgent: (slug: string) => void;
  /** The narrow layout's ≡ (the sidebar is behind it): drawn in the top bar when given. */
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  const { agents } = usePackageAgents();
  const { models } = useModelCatalog();
  const projects = useAgentsRead(typeof window.api.agentsProjects === "function" ? () => window.api.agentsProjects() : null, 0);
  const leadSlug = useLeadSlug();
  const pushAppToast = useStore((s) => s.pushAppToast);
  const [opening, setOpening] = useState<string | null>(null);
  // the proposal in the review panel, as the card last saw it: it stays (with its outcome) until the person closes the panel, even after the box stops listing it as waiting
  const [reviewing, setReviewing] = useState<AgentChange | null>(null);
  // an Update is only drawn where its action exists: it needs to open Manta's conversation
  const canOpenManta = typeof window.api.agentsOpenChat === "function";

  const names = new Map((projects.data ?? []).map((p) => [p.slug, p.name]));
  const rows = teamRows(agents, tasks.data?.running, (slug) => names.get(slug) ?? slug, models);
  const proposals = proposalRows(needs.data?.changes);

  /** Opens Manta's conversation; with `text`, types it in the message box (nothing is sent). */
  const goToManta = async (key: string, text: string | null) => {
    if (opening) return;
    setOpening(key);
    try {
      if (text == null) await openManta(leadSlug);
      else await openMantaWith(leadSlug, text);
    } catch (e) {
      pushAppToast({ tone: "error", message: openFailure("Manta", e) });
    } finally {
      setOpening(null);
    }
  };

  return (
    <div className="wm-screen wm-team" data-screen="wm-team">
      <div className="wm-top">
        <WmNavButton onOpenMenu={onOpenMenu} menuOpen={menuOpen} />
        <b>Team</b>
        {canOpenManta && (
          <div className="wm-top-end">
            <button type="button" className="wm-btn" disabled={opening != null} aria-busy={opening === "new" || undefined} onClick={() => void goToManta("new", NEW_AGENT_PROMPT)}>
              New agent
            </button>
          </div>
        )}
      </div>
      <WmScroll>
        <div className="wm-page">
          <h1>Team</h1>
          {proposals.length > 0 && (
            <section className="wm-sec" aria-labelledby="wm-team-wait-h">
              <h2 id="wm-team-wait-h">Waiting for your click</h2>
              <div className="wm-card" data-testid="wm-team-waiting">
                {proposals.map((p) => (
                  <div key={p.id} className="wm-srow" data-testid="wm-team-proposal">
                    <div>
                      <b>{p.lead}</b> {p.text}
                      {p.detail && <small>{p.detail}</small>}
                    </div>
                    <div className="wm-btns">
                      <button type="button" className="wm-btn wm-btn-p" onClick={() => setReviewing(p.change)}>
                        Review
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
          <section className="wm-sec" aria-labelledby="wm-team-agents-h">
            <h2 id="wm-team-agents-h">Agents</h2>
            <div className="wm-card wm-tblwrap">
              <table className="wm-tbl">
                <caption className="sr-only">Agents</caption>
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col">Works on</th>
                    <th scope="col">Model</th>
                    <th scope="col">Now</th>
                    <th scope="col">
                      <span className="sr-only">Update</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.slug} data-testid="wm-team-row" data-slug={r.slug}>
                      <td>
                        <span className="wm-who">
                          <AgentBadge size="md" agent={{ name: r.name, slug: r.slug, color: r.color }} />
                          <span className="wm-who-t">
                            {r.isLead ? (
                              <button type="button" className="wm-link" disabled={!canOpenManta || opening != null} onClick={() => void goToManta(`open:${r.slug}`, null)}>
                                {r.name}
                              </button>
                            ) : (
                              <button type="button" className="wm-link" onClick={() => onOpenAgent(r.slug)}>
                                {r.name}
                              </button>
                            )}
                            {r.about && <small>{r.about}</small>}
                          </span>
                        </span>
                      </td>
                      <td data-label="Works on">{r.worksOn}</td>
                      <td data-label="Model">{r.model}</td>
                      <td data-label="Now">
                        {r.running > 0 && (
                          <span className="wm-runct">
                            <StatusLogo state="run" />
                            {r.running} running
                          </span>
                        )}
                      </td>
                      <td className="wm-upd">
                        {canOpenManta && !r.isLead && (
                          <button type="button" className="wm-btn wm-btn-ghost" disabled={opening != null} aria-busy={opening === `upd:${r.slug}` || undefined} aria-label={`Update ${r.name}`} onClick={() => void goToManta(`upd:${r.slug}`, updatePrompt(r.slug))}>
                            Update
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </WmScroll>
      <Sheet open={reviewing != null} onClose={() => setReviewing(null)} title={reviewing ? proposalTitle(reviewing) : ""} testId="wm-team-review">
        <div className="wm-sheet-body">
          {reviewing && (
            <AgentChangeView
              change={reviewing}
              onChange={(next) => {
                setReviewing(next);
                void needs.reload();
              }}
            />
          )}
        </div>
      </Sheet>
    </div>
  );
}

const proposalTitle = (c: AgentChange): string => (c.kind === "create" ? `New agent: ${c.agentName}` : `Change to ${c.agentName}`);
