import assert from "node:assert/strict";
import { test } from "node:test";
import { createMeter } from "./providerMeter.mjs";

test("reservations prevent concurrent overspend; missing usage retains the full reservation", () => {
  const meter = createMeter(6);
  const initial = meter.reserve(5);
  assert.throws(() => meter.reserve(2), /spend cap/);
  initial(1);
  const lost = meter.reserve(4.5);
  lost(null);
  assert.equal(meter.spent, 1);
  assert.equal(meter.unconfirmed, 4.5);
  assert.throws(() => meter.reserve(1), /spend cap/);
  assert.throws(() => lost(0), /settled/);
});
