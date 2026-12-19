// The colour of a project (UI build plan §2.2 #5): one of eight token hues, picked by a stable hash of the project's slug. No setting; a project keeps its colour
// on every screen and on every device, because desktop, web and iOS all run this same function (`projectHue.fixture.json` pins slug → index for the port).
//
// FNV-1a, 32 bits, over the UTF-8 bytes of the slug, modulo the number of hues. The hues themselves are `--hue-1 … --hue-8` in src/renderer/tokens-wm.css, each
// checked at 3:1 against `--card` in both themes (tokens-wm.test.ts).

export const PROJECT_HUE_COUNT = 8;

/** @param {string} slug @returns {number} 0 … 7 */
export function projectHueIndex(slug) {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(String(slug))) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % PROJECT_HUE_COUNT;
}

/** The CSS value to paint a project's colour with: `var(--hue-3)`. */
export function projectHue(slug) {
  return `var(--hue-${projectHueIndex(slug) + 1})`;
}
