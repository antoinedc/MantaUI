// @vitest-environment jsdom
// The demo's agent conversations (`&wmagents`): Manta's and Dev's are windows of the agents' tmux session, in their agents' home folders (what makes the app treat them as agents'), and answer
// with the work-chat transcript. Without the flag the demo has neither.

import { afterEach, describe, expect, it, vi } from "vitest";
import { agentOfHome } from "../agentConversations";
import { AGENTS_TMUX_SESSION } from "../agentDispatch";

async function demo(extra: string) {
  vi.resetModules();
  window.history.pushState({}, "", `/?demo&desktop&state=work-chat${extra}`);
  // wrapped: the demo api is a Proxy that answers every name, `then` included, so an async function can't return it bare
  return { api: (await import("./demoApi.js")).demoApi };
}

afterEach(() => window.history.pushState({}, "", "/"));

describe("demo: agent conversations", () => {
  it("the box's tmux has the agents' session with a window for Manta (the lead) and one for Dev, each in its agent's home", async () => {
    const { api } = await demo("&wmagents");
    const snap = (await api.syncSnapshot!({})) as { changed: { projects: { tmuxSession: string; windows: { index: number; name: string; paneCurrentPath: string; opencodeSessionId: string }[] }[] } };
    const agents = snap.changed.projects.find((p) => p.tmuxSession === AGENTS_TMUX_SESSION)!;
    const list = (await api.agentsList!()) as { slug: string; name: string; role: string }[];
    expect(agents.windows.map((w) => agentOfHome(w.paneCurrentPath, list)?.slug)).toEqual(["manta", "dev"]);
    expect(list.find((a) => a.slug === "manta")!.role).toBe("lead");
    expect(await api.agentsOpenChat!({ slug: "manta" })).toEqual({ tmuxSession: AGENTS_TMUX_SESSION, windowIndex: 0 });
    for (const w of agents.windows) expect(((await api.opencodeMessages!(w.opencodeSessionId, { view: true })) as unknown[]).length).toBeGreaterThan(5);
  });

  it("&wmagents=dev: the rail's Manta row opens Dev's window instead", async () => {
    const { api } = await demo("&wmagents=dev");
    expect(await api.agentsOpenChat!({ slug: "manta" })).toEqual({ tmuxSession: AGENTS_TMUX_SESSION, windowIndex: 1 });
  });

  it("without the flag the box has no agents' session", async () => {
    const { api } = await demo("");
    const snap = (await api.syncSnapshot!({})) as { changed: { projects: { tmuxSession: string }[] } };
    expect(snap.changed.projects.some((p) => p.tmuxSession === AGENTS_TMUX_SESSION)).toBe(false);
  });
});
