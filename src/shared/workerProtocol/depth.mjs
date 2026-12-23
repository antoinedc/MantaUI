import { MAX_DEPTH } from "./constants.mjs";

/** Does this JSON text nest deeper than `max`? Read without parsing, so any text is safe to ask about. */
export function tooDeep(text, max = MAX_DEPTH) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      for (i++; i < text.length && text.charCodeAt(i) !== 34; i++) if (text.charCodeAt(i) === 92) i++;
    } else if (c === 123 || c === 91) {
      if (++depth > max) return true;
    } else if (c === 125 || c === 93) depth--;
  }
  return false;
}
