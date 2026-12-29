// The dashboard's slim metered (pay-per-token) rows: role + price, no gauge.

const isRate = (v) => typeof v === "number" && Number.isFinite(v);
const dollar = (v) => (isRate(v) ? Math.max(0, v) : 0);

/**
 * PURE. The $ of a million tokens of this model over `mix` (the fractions of the four token kinds, summing to 1); null
 * without an input and an output rate. A missing cache rate is not free: cached tokens bill at the input rate.
 */
function mixPrice(cost, mix) {
  if (!isRate(cost?.input) || !isRate(cost?.output)) return null;
  const rate = (v) => (isRate(v) ? dollar(v) : dollar(cost.input));
  return dollar(cost.input) * mix.input + dollar(cost.output) * mix.output + rate(cost.cacheRead) * mix.cacheRead + rate(cost.cacheWrite) * mix.cacheWrite;
}

/**
 * PURE. Eight rows of priced models that no plan's usage window covers, most expensive first. The providers take turns
 * for the rows (each one's most expensive first), so one with many expensive models can't push the others off.
 * A credit account is billed per token, so its models are listed, marked as such,
 * even when it has a window (bought credits).
 * `models` are normalised provider models, `snapshots` the usage readers' latest
 * snapshots, `cacheShare` the summary's token totals (the price mix).
 */
export function meteredRows({ models = [], snapshots = [], cacheShare = {} } = {}) {
  // A snapshot names its reader ("claude"); the models carry the provider ids that reader covers ("anthropic").
  const credit = new Set(snapshots.filter((s) => s.kind === "credit").flatMap((s) => s.providerIDs ?? []));
  const covered = new Set(
    snapshots.filter((s) => s.kind !== "credit" && s.windows?.length > 0).flatMap((s) => s.providerIDs ?? []),
  );
  const cs = cacheShare ?? {};
  const denom = (cs.input ?? 0) + (cs.output ?? 0) + (cs.cacheRead ?? 0) + (cs.cacheWrite ?? 0);
  const mix =
    denom > 0
      ? {
          input: (cs.input ?? 0) / denom,
          output: (cs.output ?? 0) / denom,
          cacheRead: (cs.cacheRead ?? 0) / denom,
          cacheWrite: (cs.cacheWrite ?? 0) / denom,
        }
      : { input: 0.5, output: 0.5, cacheRead: 0, cacheWrite: 0 };
  const seen = new Set();
  const rows = [];
  for (const model of models) {
    const prov = typeof model?.providerID === "string" ? model.providerID : "";
    if (!prov || covered.has(prov)) continue;
    const id = typeof model?.id === "string" ? model.id : "";
    if (!id) continue;
    const price = mixPrice(model.cost, mix);
    if (price === null) continue; // an unpriced endpoint is not listed
    const key = `${prov}/${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      name: `${prov} · ${id}`,
      role: credit.has(prov) ? "pay-per-token endpoint · credit account" : "pay-per-token endpoint",
      price: `$${price.toFixed(2)} / Mtok blended`,
      _price: price,
      _prov: prov,
    });
  }
  // Show the most expensive — otherwise which models appear is arbitrary. `_turn` is a row's rank within its provider.
  const byPrice = (a, b) => b._price - a._price;
  rows.sort(byPrice);
  const taken = new Map();
  for (const row of rows) {
    row._turn = taken.get(row._prov) ?? 0;
    taken.set(row._prov, row._turn + 1);
  }
  return rows
    .sort((a, b) => a._turn - b._turn || byPrice(a, b))
    .slice(0, 8)
    .sort(byPrice)
    .map(({ _price, _prov, _turn, ...rest }) => rest);
}
