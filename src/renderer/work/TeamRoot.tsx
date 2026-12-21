// The new shell's Team pages (UI build plan rows 19 and 20): the Team list, or one agent's page. Which one is `wmView` (App state), the same way `AgentsRoot` is for today's pages. Today's Fleet and
// agent pages are not touched: with the switch off this file is not rendered.

import type { FleetTasks, NeedsYou } from "../../shared/types";
import { AgentProfile } from "../agents/AgentProfile";
import type { AgentsRead } from "../agents/useAgentsRead";
import type { WmView } from "../shell/wmView";
import { TeamPage } from "./TeamPage";

export function TeamRoot({ view, setView, needs, tasks, onOpenMenu, menuOpen }: {
  view: Extract<NonNullable<WmView>, { page: "team" | "agent" }>;
  setView: (v: WmView) => void;
  needs: AgentsRead<NeedsYou>;
  tasks: AgentsRead<FleetTasks>;
  onOpenMenu?: () => void;
  menuOpen?: boolean;
}) {
  if (view.page === "agent") {
    return <AgentProfile key={view.slug} slug={view.slug} initialTab={view.tab} onBack={() => setView({ page: "team" })} onOpenMenu={onOpenMenu} menuOpen={menuOpen} />;
  }
  return <TeamPage needs={needs} tasks={tasks} onOpenAgent={(slug) => setView({ page: "agent", slug })} onOpenMenu={onOpenMenu} menuOpen={menuOpen} />;
}
