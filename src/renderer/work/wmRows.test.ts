// Every sheet in index.css is loaded on every page, so a row class two sheets lay out differently takes the later one everywhere (the routine page's rows were squeezed into the Sessions tab's icon column).

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dir = new URL("./", import.meta.url);

describe("the shared row `.wm-srow`", () => {
  it("is laid out by wmTeam.css alone (Settings' own rows are scoped to `.wm-set`)", () => {
    const owners = readdirSync(dir)
      .filter((f) => f.endsWith(".css"))
      .filter((f) => /(?:^|[,}])\s*\.wm-srow\s*[,{]/.test(readFileSync(new URL(f, dir), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")));
    expect(owners).toEqual(["wmTeam.css"]);
  });
});
