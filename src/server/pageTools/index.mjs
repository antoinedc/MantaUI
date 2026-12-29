// The one script the box adds, first in <head>, to a PAGE it serves to the app's frame: the declared controls (`pageViewsScript.mjs`), the mockup boards (`canvas.mjs`), the toolbar and its gestures (`tools.mjs`, `ink.mjs`, on the editing engine `locate.mjs`, `layer.mjs`, `parts.mjs`) and the pinned feedback
// (`pinScript.mjs`), the check of a next version (`check.mjs`), and one press asked by the app (`press.mjs`), joined. Each is a self-contained function, stringified; the canvas and the tools are started before the pins so that their listeners are first in line.

import { pinFrame } from "../pinScript.mjs";
import { viewsKit } from "../pageViewsScript.mjs";
import { canvasFrame } from "./canvas.mjs";
import { checkKit } from "./check.mjs";
import { inkKit } from "./ink.mjs";
import { layerKit } from "./layer.mjs";
import { locateKit } from "./locate.mjs";
import { partsKit } from "./parts.mjs";
import { perfectFreehandKit } from "./perfectFreehand.mjs";
import { pressKit } from "./press.mjs";
import { toolsKit } from "./tools.mjs";

/** A function's source without its whole-line comments and indentation. Only lines that START with a comment go, so no string or regular expression is touched. */
export const stripped = (fn) => fn.toString()
  .replace(/^[ \t]*\/\*[\s\S]*?\*\/[ \t]*$/gm, "")
  .replace(/^[ \t]*\/\/.*$/gm, "")
  .replace(/^[ \t]+/gm, "")
  .replace(/\n{2,}/g, "\n");

// The order of the listeners is the order of who answers first: the canvas (a drag with Hand or Space), then the tools (every event on their pieces stops there), then the pins.
// The press is added last, so that it doesn't hear what the others stop.
export const PAGE_TOOLS_SCRIPT = `<script>(function(window,document,parent){var canvas=(${stripped(canvasFrame)})(window,document,parent);var tools=(${stripped(toolsKit)})(window,document,parent,canvas);var kit=(${stripped(viewsKit)})(window,document);var pins=(${stripped(pinFrame)})(window,document,parent,kit,canvas);if(!pins)return;canvas.pins(pins);(${stripped(pressKit)})(window,document,parent,canvas,tools,kit);try{var locate=(${stripped(locateKit)})(window,document,pins);var parts=(${stripped(partsKit)})(window,document,locate);(${stripped(checkKit)})(window,document,parent,pins,kit,locate,parts);var stroke=(function(){/*! perfect-freehand 1.2.3 | MIT License | Copyright (c) 2021 Stephen Ruiz Ltd */\nreturn (${stripped(perfectFreehandKit)})()})();tools.start(pins,locate,(${stripped(layerKit)})(window,document,locate),parts,(${stripped(inkKit)})(window,document,locate,parts,stroke))}catch(x){parent.postMessage({fault:"redraws"},"*")}})(window,document,parent);</script>`;
