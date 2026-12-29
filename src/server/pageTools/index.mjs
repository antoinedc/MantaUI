// The one script the box adds, first in <head>, to a PAGE it serves to the app's frame: the declared controls (`pageViewsScript.mjs`), the mockup boards (`canvas.mjs`) and the pinned feedback
// (`pinScript.mjs`), joined. Each is a self-contained function, stringified; the canvas is started before the pins so that its listeners are first in line.

import { pinFrame } from "../pinScript.mjs";
import { viewsKit } from "../pageViewsScript.mjs";
import { canvasFrame } from "./canvas.mjs";

/** A function's source without its whole-line comments and indentation. Only lines that START with a comment go, so no string or regular expression is touched. */
export const stripped = (fn) => fn.toString()
  .replace(/^[ \t]*\/\*[\s\S]*?\*\/[ \t]*$/gm, "")
  .replace(/^[ \t]*\/\/.*$/gm, "")
  .replace(/^[ \t]+/gm, "")
  .replace(/\n{2,}/g, "\n");

export const PAGE_TOOLS_SCRIPT = `<script>(function(window,document,parent){var canvas=(${stripped(canvasFrame)})(window,document,parent);var pins=(${stripped(pinFrame)})(window,document,parent,(${stripped(viewsKit)})(window,document),canvas);if(pins)canvas.pins(pins)})(window,document,parent);</script>`;
