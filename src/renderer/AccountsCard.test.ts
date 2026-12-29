// @vitest-environment jsdom
//
// ===== AccountsCard pure row logic (BET-1250) =====
//
// The merged Accounts list's row logic is extracted as pure functions
// (helpText, declaredPriceLabel) so they are testable without a DOM.

import { describe, it, expect } from "vitest";
import {
  declaredPriceLabel,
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




describe("declaredPriceLabel", () => {
  const ep = { id: "voska", name: "Voska", baseURL: "https://x", hasApiKey: true, enabledModels: ["a", "b"] };
  it("says the declared price of an enabled model", () => {
    expect(declaredPriceLabel(ep, { "voska/b": { price: { input: 1, output: 2.5 } } })).toBe("$1.00 / $2.50 per M");
  });
  it("says nothing without one", () => {
    expect(declaredPriceLabel(ep, { "voska/a": { price: "free" } })).toBeUndefined();
    expect(declaredPriceLabel(ep, undefined)).toBeUndefined();
  });
});
