// P11 (A11.2): the old screens are gone and nothing may bring them back by import, and the renderer calls no `topics:*` channel (the box still answers them for other clients).
// Imports that point at a missing file already fail the typecheck; this names the modules, and reads the renderer's sources for the topics channels.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const RENDERER = dirname(fileURLToPath(import.meta.url));
const sources = (dir = RENDERER): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name) ? [join(dir, e.name)] : []));

const DELETED = [
  "AgentsSection.tsx", "WorkspaceRow.tsx", "RailGlide.tsx", "BackgroundCards.tsx", "ChatTaskCards.tsx", "TaskSidePanel.tsx", "RoutinesRoot.tsx", "RoutinesPane.tsx",
  "agents/FleetPage.tsx", "agents/FleetProjects.tsx", "agents/FleetRows.tsx", "agents/FleetDetails.tsx", "agents/NeedsYou.tsx", "agents/ViewItemDialog.tsx", "agents/AgentsRoot.tsx",
  "topics/topicsStore.ts", "topics/useProjectTopics.tsx", "topics/AllTopicsPanel.tsx", "work/tokens-wm.css", "tokens-wm.css",
];

describe("the old screens are gone", () => {
  it("none of the deleted files exists", () => {
    for (const f of DELETED) expect(existsSync(join(RENDERER, f)), f).toBe(false);
  });

  it("no renderer source imports a deleted module", () => {
    const names = DELETED.map((f) => f.replace(/\.(tsx?|css)$/, ""));
    for (const file of sources()) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/from\s+["'](\.[^"']*)["']/g)) {
        const target = resolve(dirname(file), m[1]).replace(/\\/g, "/");
        for (const n of names) expect(target.endsWith(`/renderer/${n}`), `${file} imports ${n}`).toBe(false);
      }
    }
  });

  it("the renderer calls no topics channel", () => {
    for (const file of sources()) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/IPC\.topics|["']topics:(thread|list|membership|move|undo-move|seen)["']|\btopics(Thread|List|Membership|Move|UndoMove|Seen)\b/);
    }
  });
});
