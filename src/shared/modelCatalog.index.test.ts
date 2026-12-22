// The per-catalogue index inside createModelIndex: it must not change a single
// answer (the snapshot was recorded by the matcher BEFORE the index existed),
// and a lookup must not redo the catalogue-wide string work.

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createModelIndex, type ModelCatalogEntry } from "./modelCatalog.mjs";

const FIXTURE = JSON.parse(
  readFileSync(new URL("../server/fixtures/modelCatalog.fixture.json", import.meta.url), "utf-8"),
) as ModelCatalogEntry[];

// Two spellings of one normalised id: the first one wins.
const TWINS: ModelCatalogEntry[] = [
  { id: "acme/Twin-7.1", name: "Twin first", limit: { context: 1000 } },
  { id: "ACME/twin_7-1", name: "Twin second", limit: { context: 2000 } },
];

const ENTRIES = [...FIXTURE, ...TWINS];

function variants(e: ModelCatalogEntry): string[] {
  const id = e.id ?? "";
  const bare = id.split("/").pop() ?? "";
  return [id, bare, `${bare}-fast`, `${bare}-20251101`, e.name ?? ""].filter((v) => v !== "");
}

describe("createModelIndex — indexed lookups", () => {
  it("answers every id and variant as before, with and without endpoint facts", () => {
    const index = createModelIndex(ENTRIES);
    const answers: string[] = [];
    for (const e of ENTRIES) {
      const facts = {
        modalities: e.modalities?.input,
        context: e.limit?.context,
        output: e.limit?.output,
      };
      for (const v of variants(e)) {
        for (const f of [undefined, facts]) {
          const m = index.matchModel(v, f);
          answers.push(
            `${v} ${f ? "+facts" : ""} => ${m.kind} ${m.confidence ?? "-"} ${m.evidence ?? "-"} [${m.candidates.map((c) => c.id).join(", ")}]`,
          );
        }
      }
    }
    expect(answers).toMatchSnapshot();
  });

  it("keeps the first of two entries that normalise to the same id", () => {
    const index = createModelIndex(ENTRIES);
    expect(index.lookupModel("acme/twin-7.1")).toBe(TWINS[0]);
    expect(index.matchModel("ACME/twin_7-1").candidates).toEqual([TWINS[0]]);
  });

  it("does not re-normalise the catalogue for each unknown id", () => {
    // Every id normalisation or tokenisation lower-cases its input once, so the
    // count of those calls for a repeat lookup must not grow with the catalogue.
    const lowerCasings = (size: number) => {
      const index = createModelIndex(
        Array.from({ length: size }, (_, i) => ({ id: `acme/model-${i + 1}` })),
      );
      index.matchModel("nobody-9999.9");
      const spy = vi.spyOn(String.prototype, "toLowerCase");
      try {
        index.matchModel("stranger-9999.8");
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    expect(lowerCasings(300)).toBe(lowerCasings(3));
  });
});
