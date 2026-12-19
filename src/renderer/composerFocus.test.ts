import { describe, expect, it } from "vitest";
import { withPrefill } from "./composerFocus";

describe("withPrefill", () => {
  it("an empty (or blank) box takes the words", () => {
    expect(withPrefill("", "Update dev to ")).toBe("Update dev to ");
    expect(withPrefill("  \n", "Update dev to ")).toBe("Update dev to ");
  });
  it("a draft is kept and the words go on a new line after it", () => {
    expect(withPrefill("half typed", "Update dev to ")).toBe("half typed\nUpdate dev to ");
  });
  it("the same words applied twice are not doubled", () => {
    const once = withPrefill("half typed", "Update dev to ");
    expect(withPrefill(once, "Update dev to ")).toBe(once);
    expect(withPrefill("Update dev to ", "Update dev to ")).toBe("Update dev to ");
  });
});
