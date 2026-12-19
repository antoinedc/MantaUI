// PrimitivesGallery — the work-modes primitives on one page, for the visual check against the round-9 mockup (scripts/visual/wm-foundations.mjs).
// Reachable only in demo mode (`?demo&gallery=wm-primitives`), the same dev/visual-harness door as the demo states: it is not a screen of the app and has no
// route. It goes through the REAL switch (`?ui=wm` + the demo box's `work-reads-1`), so the page also shows what the switch does; `?sheet=open` opens the panel on load.

import { useEffect, useState } from "react";
import { applyTheme, type ThemePref } from "../theme";
import { refreshBoxCapabilities } from "../hooks/useBoxCapabilities";
import { DelayedLoader } from "./DelayedLoader";
import { ReadState } from "./ReadState";
import { Sheet } from "./Sheet";
import { LOGO_WORDS, StatusLogo, type LogoState } from "./StatusLogo";
import { useWorkModesAttribute } from "./workModes";

const STATES = Object.keys(LOGO_WORDS) as LogoState[];

declare global {
  interface Window {
    /** The gallery's handle for the browser check: choose the theme preference the way Settings does. */
    __wmGallery?: { applyTheme: (pref: ThemePref) => void };
  }
}

export function PrimitivesGallery() {
  const on = useWorkModesAttribute();
  const [sheet, setSheet] = useState(() => new URLSearchParams(window.location.search).get("sheet") === "open");
  const [retries, setRetries] = useState(0);

  useEffect(() => {
    // App refreshes the box's capability list on connect; the gallery stands in for it
    void refreshBoxCapabilities();
    window.__wmGallery = { applyTheme };
    return () => {
      delete window.__wmGallery;
    };
  }, []);

  return (
    <div data-testid="wm-gallery" data-switch={on ? "on" : "off"} style={{ maxWidth: 880, margin: "0 auto", padding: "36px 32px" }}>
      <h2 style={{ margin: "0 0 10px", fontSize: 13, fontWeight: 600, color: "var(--tx2)" }}>Status logo</h2>
      <section
        data-gallery="logos"
        style={{ display: "flex", gap: 28, alignItems: "center", padding: 18, marginBottom: 36, background: "var(--card)", border: "1px solid var(--border-subtle)", borderRadius: 12, boxShadow: "var(--shadow-sm)" }}
      >
        {STATES.map((s) => (
          <StatusLogo key={s} state={s} />
        ))}
      </section>

      <h2 style={{ margin: "0 0 10px", fontSize: 13, fontWeight: 600, color: "var(--tx2)" }}>Circling loader (after 300 ms)</h2>
      <section data-gallery="loader" style={{ marginBottom: 36 }}>
        <DelayedLoader pending />
      </section>

      <h2 style={{ margin: "0 0 10px", fontSize: 13, fontWeight: 600, color: "var(--tx2)" }}>Error</h2>
      <section data-gallery="error" style={{ marginBottom: 36 }}>
        <ReadState loading={false} error="Couldn't load this task's history. Try again" subject="this task’s history" onRetry={() => setRetries((n) => n + 1)} />
        <p data-testid="wm-retries" style={{ margin: 0, fontSize: 12, color: "var(--tx3)" }}>
          {retries} retries
        </p>
      </section>

      <button type="button" data-testid="wm-open-sheet" onClick={() => setSheet(true)}>
        Open the side panel
      </button>
      <Sheet open={sheet} onClose={() => setSheet(false)} title="#212 Google's earlier closing time wins">
        <div style={{ padding: "18px 24px" }}>
          <p style={{ margin: 0, color: "var(--tx2)", fontSize: 13 }}>The panel's body is the screen's own: this page shows only its frame.</p>
        </div>
      </Sheet>
    </div>
  );
}
