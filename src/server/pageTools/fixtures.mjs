// For the tests of this folder: a jsdom document with the pin script and the three editing factories, built from their TEXT as the box puts them into a page.
// jsdom lays nothing out: every element gets the box its `data-box="left top width height"` says, else a 10 px one.

import { JSDOM } from "jsdom";
import { pinFrame } from "../pinScript.mjs";
import { viewsKit } from "../pageViewsScript.mjs";
import { locateKit } from "./locate.mjs";
import { layerKit } from "./layer.mjs";
import { partsKit } from "./parts.mjs";

const bare = (fn) => new Function(`return (${fn.toString()})`)();

export function boot(body) {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${body}</body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  const box = (el) => {
    const [left, top, width, height] = (el.getAttribute("data-box") ?? "0 0 10 10").split(" ").map(Number);
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
  };
  const hidden = (el) => !!el.closest("[hidden]") || el.style.display === "none";
  window.Element.prototype.getBoundingClientRect = function () { return box(this); };
  window.Element.prototype.getClientRects = function () { return hidden(this) ? [] : [box(this)]; };
  window.Element.prototype.checkVisibility = function () { return !hidden(this); };
  document.elementsFromPoint = (x, y) => [...document.querySelectorAll("body *")].filter((el) => {
    const r = box(el);
    return el.hasAttribute("data-box") && !hidden(el) && x >= r.left && x < r.right && y >= r.top && y < r.bottom;
  }).reverse();
  const app = { postMessage() {} };
  const pins = bare(pinFrame)(window, document, app, bare(viewsKit)(window, document));
  const locate = bare(locateKit)(window, document, pins);
  const layer = bare(layerKit)(window, document, locate);
  const parts = bare(partsKit)(window, document, locate);
  /** The app's message, which is how the page learns the declared controls. */
  const views = (list) => {
    const e = new window.Event("message");
    Object.assign(e, {});
    Object.defineProperty(e, "data", { value: { mantaPins: { mode: false, marks: [], views: list } } });
    Object.defineProperty(e, "source", { value: app });
    window.dispatchEvent(e);
  };
  const $ = (sel) => document.querySelector(sel);
  const frames = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((ok) => window.requestAnimationFrame(() => ok())); };
  return { window, document, app, pins, locate, layer, parts, views, $, frames };
}

/** A change as the app sends it to the frame. */
export const change = (target, edits, key = "c1") => ({ key, n: 1, target, edits, draw: null });
