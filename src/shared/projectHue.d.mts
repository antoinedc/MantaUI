export const PROJECT_HUE_COUNT: number;
/** 0 … 7: which of the eight project hues a slug gets. */
export function projectHueIndex(slug: string): number;
/** The CSS value to paint a project's colour with, e.g. `var(--hue-3)`. */
export function projectHue(slug: string): string;
