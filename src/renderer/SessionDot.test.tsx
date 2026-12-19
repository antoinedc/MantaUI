// @vitest-environment jsdom
//
// The status dot of a session (SessionRow.tsx): 7px, one tint per status, the ring and pulse only where the user is wanted or the work runs, a hollow ring for a stop on a limit, and a title.

import { describe, it, expect, afterEach } from "vitest";
import { mount, type Harness } from "./testHarness";
import { SessionDot, type SessionStatus } from "./SessionRow";

describe("SessionDot", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const dot = () => h!.container.querySelector<HTMLElement>('[data-testid="session-dot"]')!;

  it("is a 7px circle, hidden from the reader, with the tooltip it is given", () => {
    h = mount(<SessionDot status="idle" title="Waiting" />);
    expect(dot().className).toContain("h-[7px]");
    expect(dot().className).toContain("w-[7px]");
    expect(dot().className).toContain("rounded-full");
    expect(dot().getAttribute("aria-hidden")).toBe("true");
    expect(dot().title).toBe("Waiting");
  });

  it.each<[SessionStatus, string]>([
    ["default", "bg-text-quiet"],
    ["run", "bg-accent"],
    ["att", "bg-danger"],
    ["idle", "bg-warn"],
    ["ok", "bg-ok"],
    ["halted", "border-warn"],
  ])("%s carries %s", (status, cls) => {
    h = mount(<SessionDot status={status} />);
    expect(dot().dataset.status).toBe(status);
    expect(dot().className).toContain(cls);
  });

  it("run and att are ringed and pulse; the others are not", () => {
    for (const s of ["run", "att"] as const) {
      h = mount(<SessionDot status={s} />);
      expect(dot().className).toContain("animate-pulse");
      h.unmount();
    }
    h = mount(<SessionDot status="ok" />);
    expect(dot().className).not.toContain("animate-pulse");
  });
});
