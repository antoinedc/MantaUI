// @vitest-environment jsdom
//
// P9: how the new shell places a ping (suppress / toast / OS banner), which project counts as on screen, and what the window tells main for the presence beacon.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { DesktopNotifyPayload } from "../../shared/types";
import { installMockApi, mount, type Harness } from "../testHarness";
import { currentPingToasts, resetPingToasts } from "./pingToasts";
import { routePing, shownProject, useWmPings } from "./useWmPings";

const ping = (over: Partial<DesktopNotifyPayload> = {}): DesktopNotifyPayload => ({ kind: "decision", title: "Envie needs you", body: "Q?", sessionId: null, tag: "decision-envie", project: "envie", target: { kind: "decision", key: null }, ...over });

describe("shownProject", () => {
  const base = { pageSlug: null, conversationOnScreen: false, openedSlug: null, openedWindowShows: false };
  it("a project's own page is the project on screen, any tab", () => {
    expect(shownProject({ ...base, pageSlug: "envie" })).toBe("envie");
  });
  it("with no page over it, the conversation of the project last opened from the shell is it, while its window shows", () => {
    expect(shownProject({ ...base, conversationOnScreen: true, openedSlug: "envie", openedWindowShows: true })).toBe("envie");
    expect(shownProject({ ...base, conversationOnScreen: true, openedSlug: "envie", openedWindowShows: false })).toBeNull();
    expect(shownProject({ ...base, conversationOnScreen: false, openedSlug: "envie", openedWindowShows: true })).toBeNull();
  });
  it("Home, Team and the rest show no project", () => {
    expect(shownProject(base)).toBeNull();
  });
});

describe("routePing", () => {
  it("suppresses a ping about the project in front, toasts one about any other while the window is in front, and leaves the banner to a window in the background", () => {
    expect(routePing(ping(), "envie", true)).toBe("suppress");
    expect(routePing(ping(), "ronda", true)).toBe("toast");
    expect(routePing(ping(), null, true)).toBe("toast");
    expect(routePing(ping(), "envie", false)).toBe("os");
  });
  it("a directive that is not one of the three is not its to place", () => {
    expect(routePing(ping({ kind: "notify" }), "envie", true)).toBeNull();
  });
});

describe("useWmPings", () => {
  let h: Harness | null = null;
  let reported: Array<string | null>;
  let focus = true;
  let api: ReturnType<typeof useWmPings>;
  const goHome = vi.fn();
  const openProject = vi.fn();

  function Probe(props: { wm?: boolean; pageSlug?: string | null }) {
    api = useWmPings({ wm: props.wm ?? true, pageSlug: props.pageSlug ?? null, conversationOnScreen: false, links: { goHome, openProject } });
    return null;
  }

  beforeEach(() => {
    reported = [];
    focus = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focus);
    installMockApi({});
    (window as unknown as { __mantaPreload: unknown }).__mantaPreload = { reportViewedProject: (s: string | null) => reported.push(s) };
  });
  afterEach(() => {
    h?.unmount();
    h = null;
    resetPingToasts();
    vi.restoreAllMocks();
    (window as unknown as { __mantaPreload: unknown }).__mantaPreload = null;
  });

  it("tells main the project on screen, and none once the window goes to the background", async () => {
    h = mount(<Probe pageSlug="envie" />);
    await h.flush();
    expect(reported.at(-1)).toBe("envie");
    focus = false;
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    expect(reported.at(-1)).toBeNull();
    focus = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(reported.at(-1)).toBe("envie");
  });

  it("says no project on a page that shows none, and says nothing at all with the old shell", async () => {
    h = mount(<Probe pageSlug={null} />);
    await h.flush();
    expect(reported.at(-1)).toBeNull();
    h.unmount();
    reported = [];
    h = mount(<Probe wm={false} pageSlug="envie" />);
    await h.flush();
    expect(reported).toEqual([]);
  });

  it("a ping about another project becomes a toast; about the project in front it becomes nothing; in the background it is left for the banner", async () => {
    h = mount(<Probe pageSlug="envie" />);
    await h.flush();
    expect(api.route(ping({ project: "envie" }))).toBe("suppress");
    expect(currentPingToasts()).toEqual([]);
    expect(api.route(ping({ project: "ronda", tag: "decision-ronda" }))).toBe("toast");
    expect(currentPingToasts().map((t) => t.id)).toEqual(["decision-ronda"]);
    focus = false;
    expect(api.route(ping({ project: "envie", tag: "decision-envie" }))).toBe("os");
    expect(currentPingToasts()).toHaveLength(1);
  });

  it("with the old shell it places nothing", async () => {
    h = mount(<Probe wm={false} />);
    await h.flush();
    expect(api.route(ping())).toBeNull();
    expect(api.follow(ping())).toBe(false);
  });

  it("a click on a banner follows the ping; the toast's action does the same", async () => {
    h = mount(<Probe />);
    await h.flush();
    expect(api.follow(ping())).toBe(true);
    expect(goHome).toHaveBeenCalledTimes(1);
    api.open({ id: "t", kind: "failure", title: "", body: "", action: "Open", target: { kind: "failure", itemId: null, number: null, runId: "j" }, project: "ronda", ttl: 8000 });
    expect(openProject).toHaveBeenCalledWith("ronda");
  });
});
