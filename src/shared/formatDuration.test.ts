import { describe, it, expect } from "vitest";
import { formatTimerDuration, formatResetDistance, formatWait } from "./formatDuration.mjs";

const H = 3_600_000;
const M = 60_000;

describe("formatTimerDuration", () => {
  it("reads h/m/s with the zero parts dropped", () => {
    expect(formatTimerDuration(45_000)).toBe("45s");
    expect(formatTimerDuration(57 * M)).toBe("57m");
    expect(formatTimerDuration(2 * H + 10 * M)).toBe("2h10m");
    expect(formatTimerDuration(3 * H)).toBe("3h");
    expect(formatTimerDuration(NaN)).toBe("0s");
  });
});

describe("formatResetDistance", () => {
  it("climbs 45m / 2h10m / 1d2h / 2d (the usage popover's ladder)", () => {
    expect(formatResetDistance(30_000)).toBe("under a minute");
    expect(formatResetDistance(45 * M)).toBe("45m");
    expect(formatResetDistance(2 * H + 10 * M)).toBe("2h10m");
    expect(formatResetDistance(26 * H)).toBe("1d2h");
    expect(formatResetDistance(48 * H)).toBe("2d");
    expect(formatResetDistance(0)).toBe("now");
  });
});

describe("formatWait", () => {
  it("prints a wait on the same ladder, never as minutes past an hour (#108)", () => {
    expect(formatWait(95 * M)).toBe("1h35m");
    expect(formatWait(1440 * M)).toBe("1d");
    expect(formatWait(3840 * M)).toBe("2d16h");
    expect(formatWait(33_360 * M)).toBe("23d4h");
  });

  it("rounds a partial minute up and floors at one minute, as the retry text always did", () => {
    expect(formatWait(61_000)).toBe("2m");
    expect(formatWait(2 * M)).toBe("2m");
    expect(formatWait(1)).toBe("1m");
    expect(formatWait(30_000)).toBe("1m");
  });

  it("is null when there is no wait", () => {
    expect(formatWait(0)).toBeNull();
    expect(formatWait(-5)).toBeNull();
    expect(formatWait(null)).toBeNull();
    expect(formatWait(undefined)).toBeNull();
    expect(formatWait(NaN)).toBeNull();
  });
});
