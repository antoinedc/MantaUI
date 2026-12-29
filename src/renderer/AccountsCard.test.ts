// @vitest-environment jsdom
//
// ===== AccountsCard pure row logic (BET-1250) =====
//
// The merged Accounts list's row logic is extracted as pure functions
// (helpText) so they are testable without a DOM.

import { describe, it, expect } from "vitest";
import {
  helpText,
  type AccountRowModel,
} from "./AccountsCard";

const subscription = (over: Partial<AccountRowModel> = {}): AccountRowModel => ({
  id: "anthropic",
  className: "Supported",
  kind: "subscription",
  name: "Claude",
  plan: "Max 20x",
  connected: true,
  ...over,
});


describe("helpText", () => {
  it("supported row: class · kind · plan", () => {
    expect(helpText(subscription())).toBe("Supported · subscription · Max 20x");
  });

});
