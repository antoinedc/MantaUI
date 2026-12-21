// Test support for the tests that drive the real <App/> (the rail, a page, back): a paired box, and the three handles those tests use. Not shipped (only tests import it).

import { act } from "react";
import { installDialogPolyfill, resetStore, type Harness } from "../testHarness";
import { useStore } from "../store";
import { resetPackageAgentsForTest } from "../packageAgents";

const VALID_BOX = "7f3a9c1e0b8d4a62f1c9e5b7d0a4f8c2";

/** A paired box with one project (Envie) and nothing selected: what <App/> needs to boot on Home. Call in `beforeEach`. */
export function prepareApp(): void {
  installDialogPolyfill();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).__mantaPreload = null;
  resetPackageAgentsForTest();
  resetStore();
  act(() => {
    useStore.setState({
      loaded: true,
      onboardingForced: false,
      serverUrl: `https://${VALID_BOX}.boxes.mantaui.com`,
      boxId: VALID_BOX,
      boxToken: VALID_BOX,
      projects: [{ tmuxSession: "envie", defaultCwd: "/x", attached: false, windows: [] }] as never,
      activeProjectName: null,
      activeWindowByProject: {},
    });
  });
}

/** A paired box whose Envie project (`projects`) has its window 0 selected, with a `refresh` that does nothing and the given `activateWindow`: the state the project-page tests boot <App/> in. Call inside `act`. */
export function pairEnvie(projects: unknown, activateWindow: unknown): void {
  useStore.setState({
    loaded: true,
    onboardingForced: false,
    serverUrl: `https://${VALID_BOX}.boxes.mantaui.com`,
    boxId: VALID_BOX,
    boxToken: VALID_BOX,
    projects: projects as never,
    activeProjectName: "envie",
    activeWindowByProject: { envie: 0 },
    status: {},
    liveRunning: {},
    drafts: [],
    activeDraftId: null,
    refresh: (() => Promise.resolve()) as never,
    activateWindow: activateWindow as never,
  });
}

/** `q` (one element), `press` (a click, then the reads it causes) and `rail` (a row of the rail by its label) over the mounted harness. */
export function appDom(harness: () => Harness | null) {
  const q = (sel: string) => harness()!.container.querySelector<HTMLElement>(sel);
  const press = async (el: HTMLElement) => {
    await act(async () => void el.click());
    await harness()!.flush();
    await harness()!.flush();
  };
  const rail = (label: RegExp) => [...harness()!.container.querySelectorAll<HTMLElement>("nav.wm-side button")].find((b) => label.test(b.textContent ?? ""))!;
  return { q, press, rail };
}
