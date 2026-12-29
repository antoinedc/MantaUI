// What a delivered page says its own controls show (spec docs/superpowers/specs/2026-12-28-visual-mockups.md §3). Read once from the stored HTML with a parser, never by
// running the page: `data-manta-control` / `data-manta-value` / `data-manta-shows` on the page's ordinary controls, and the optional `<script type="application/json"
// id="manta-views">` block for what a control in the file can't say. The result is data: it is stored with the version, and a bad declaration never stops a delivery.
import Ajv from "ajv";
import { parse } from "parse5";

export const VIEWS_BLOCK_MAX_BYTES = 16 * 1024;
export const CHOICES_MAX = 8;
export const VALUES_MAX = 64;
export const ACTIONS_MAX = 32;
export const LABEL_MAX = 80;
const DROPPED_MAX = 20;
export const BOARD_NAME_MAX = 60;
const BOARDS_SAID_MAX = 12;
// what one label read may visit: without these, a page whose controls sit inside one another is re-read once per control
const TEXT_NODES_MAX = 500;
const TEXT_CHARS_MAX = 2000;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const NAMES = "^[a-z][a-z0-9-]{0,39}$";

const str = { type: "string" };
const name = { type: "string", pattern: NAMES };
const validateBlock = new Ajv({ allErrors: false }).compile({
  type: "object", additionalProperties: false, required: ["v"],
  properties: {
    v: { const: 1 },
    choices: {
      type: "object", maxProperties: CHOICES_MAX, propertyNames: { pattern: NAMES },
      additionalProperties: {
        type: "object", additionalProperties: false, required: ["values"],
        properties: {
          label: str,
          values: {
            type: "object", maxProperties: VALUES_MAX, propertyNames: { minLength: 1, maxLength: LABEL_MAX },
            additionalProperties: { type: "object", additionalProperties: false, properties: { label: str, shows: name } },
          },
        },
      },
    },
    actions: {
      type: "object", maxProperties: ACTIONS_MAX, propertyNames: { pattern: NAMES },
      additionalProperties: {
        type: "object", additionalProperties: false,
        properties: { label: str, shows: name, when: { type: "object", maxProperties: CHOICES_MAX, propertyNames: { pattern: NAMES }, additionalProperties: { type: "string", maxLength: LABEL_MAX } } },
      },
    },
  },
});

// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const clean = (s) => String(s ?? "").replace(CONTROLS, " ").replace(/\s+/g, " ").trim();
const labelOf = (s) => clean(s).slice(0, LABEL_MAX);
/** A page's own string as it may be repeated to the agent: one line, short, quoted. */
const quoted = (s) => JSON.stringify(clean(s).slice(0, 40));

const attrsOf = (node) => new Map((node.attrs ?? []).map((a) => [a.name, a.value]));
const textOf = (node) => {
  let out = "";
  let visits = 0;
  const open = [{ nodes: [node], at: 0 }];
  while (open.length && visits < TEXT_NODES_MAX && out.length < TEXT_CHARS_MAX) {
    const level = open[open.length - 1];
    const n = level.nodes[level.at++];
    if (!n) { open.pop(); continue; }
    visits++;
    if (n.nodeName === "#text") out += n.value.slice(0, TEXT_CHARS_MAX);
    else if (n.childNodes && n.tagName !== "script" && n.tagName !== "style") open.push({ nodes: n.childNodes, at: 0 });
  }
  return out;
};
/** Every element in document order. A `<template>`'s content is not part of the page, so it is not walked. */
function elements(document) {
  const out = [];
  const stack = [document];
  while (stack.length) {
    const n = stack.pop();
    if (n.tagName) out.push(n);
    if (n.childNodes) for (let i = n.childNodes.length - 1; i >= 0; i--) stack.push(n.childNodes[i]);
  }
  return out;
}

/** A parser that reads the page once however many readers ask. */
export const parsedOnce = (html) => {
  let document;
  return () => (document ??= parse(Buffer.isBuffer(html) ? html.toString("utf8") : String(html)));
};

/**
 * What the agent is told about the boards written in the file (spec 2026-12-28-visual-mockups-technical.md P1.8), or null when there is none. It is advice: the live document decides.
 * A canvas is good when its first element child that holds EVERY board (the plane) exists. Linear in the size of the page.
 */
export function readPageBoards(html, document = parsedOnce(html)) {
  if (!/data-manta-board/i.test(Buffer.isBuffer(html) ? html.toString("utf8") : String(html))) return null;
  const names = [];
  let boards = 0;
  let unnamed = 0;
  let canvas = null;
  const all = elements(document());
  const isBoard = new Set();
  for (const el of all) {
    const attrs = attrsOf(el);
    if (!canvas && attrs.has("data-manta-canvas")) canvas = el;
    const raw = attrs.get("data-manta-board");
    if (raw === undefined) continue;
    const name = clean(raw);
    if (!name || name.length > BOARD_NAME_MAX) { unnamed++; continue; }
    boards++;
    isBoard.add(el);
    if (names.length <= BOARDS_SAID_MAX && !names.includes(quoted(name))) names.push(quoted(name));
  }
  const skipped = unnamed ? ` ${unnamed} with an empty name or one over ${BOARD_NAME_MAX} characters ${unnamed === 1 ? "is" : "are"} not a board.` : "";
  if (!boards) return skipped ? `No boards read.${skipped}` : null;
  const listed = names.slice(0, BOARDS_SAID_MAX).join(", ") + (names.length > BOARDS_SAID_MAX ? " and more" : "");
  if (boards === 1) return `Boards: ${listed}. One board is a plain page: no pan and zoom.${skipped}`;
  // the children's subtrees don't overlap, so counting each one visits every node of the canvas once
  const plane = (canvas?.childNodes ?? []).some((child) => child.tagName && elements(child).reduce((n, el) => n + (isBoard.has(el) ? 1 : 0), 0) === boards);
  if (plane) return `Boards: ${listed} on a canvas.${skipped}`;
  const row = canvas ? " Put all the boards in one row element inside `data-manta-canvas`." : "";
  return `Boards found but no \`data-manta-canvas\` around them: no pan and zoom.${row}${skipped}`;
}

/** The label a `<label>` around a radio gives it. */
const wrappingLabel = (node) => {
  for (let p = node.parentNode, up = 0; p && up < TEXT_NODES_MAX; p = p.parentNode, up++) if (p.tagName === "label") return textOf(p);
  return "";
};

/**
 * @returns {{ views: { choices: Array<{name: string, label: string, values: Array<{value: string, label: string, shows?: string}>}>, actions: Array<{name: string, label: string, when?: Record<string,string>, shows?: string}> } | null, report: string | null }}
 * `views` is what gets stored (null: a plain page); `report` is what the agent is told (null: the page declares nothing, and nothing is said).
 */
export function readPageViews(html, document = parsedOnce(html)) {
  const text = Buffer.isBuffer(html) ? html.toString("utf8") : String(html);
  // on a page with boards, their marks aren't an attempt to declare controls: only another mark is
  const declares = /data-manta-board(?![a-z0-9-])/i.test(text) ? /data-manta-(?!(?:board|canvas)(?![a-z0-9-]))|manta-views/i : /data-manta-|manta-views/i;
  if (!declares.test(text)) return { views: null, report: null };

  const choices = new Map();
  const actions = new Map();
  const dropped = new Set();
  const drop = (why) => dropped.add(why);
  const plain = (why) => ({ views: null, report: `Controls read from this page: none. The page was delivered as a plain page.\nNot read: ${why}` });

  const all = elements(document());
  const blocks = all.filter((el) => el.tagName === "script" && attrsOf(el).get("id") === "manta-views");
  let block = null;
  if (blocks.length) {
    const raw = (blocks[0].childNodes ?? []).map((c) => c.value ?? "").join("");
    if (attrsOf(blocks[0]).get("type")?.toLowerCase() !== "application/json") return plain('the manta-views block needs type="application/json"');
    if (Buffer.byteLength(raw, "utf8") > VIEWS_BLOCK_MAX_BYTES) return plain(`the manta-views block is larger than ${VIEWS_BLOCK_MAX_BYTES / 1024} KiB`);
    try { block = JSON.parse(raw); }
    catch { return plain("the manta-views block is not JSON"); } // the parser's message repeats the page's text
    if (!validateBlock(block)) {
      const err = validateBlock.errors[0];
      const extra = err.params?.additionalProperty !== undefined ? ` ${quoted(err.params.additionalProperty)}` : "";
      return plain(`the manta-views block is not valid: ${quoted(err.instancePath || "/")} ${err.message}${extra}`);
    }
  }

  const choice = (n) => {
    let c = choices.get(n);
    if (c) return c;
    if (choices.size >= CHOICES_MAX) { drop(`choice ${quoted(n)}: at most ${CHOICES_MAX} choices`); return null; }
    choices.set(n, (c = { name: n, label: "", values: new Map() }));
    return c;
  };
  // `label` is a function: it is only worked out for a value that is kept
  const addValue = (c, raw, label, shows) => {
    const value = clean(raw);
    if (!value || value.length > LABEL_MAX) return drop(`${c.name}: a value that is empty or longer than ${LABEL_MAX} characters`);
    let v = c.values.get(value);
    if (!v) {
      if (c.values.size >= VALUES_MAX) return drop(`${c.name}: more than ${VALUES_MAX} values`);
      c.values.set(value, (v = { value, label: labelOf(label()) || value }));
    }
    if (shows !== undefined && !v.shows) {
      if (NAME.test(shows)) v.shows = shows;
      else drop(`${c.name}: result name ${quoted(shows)} is not [a-z][a-z0-9-]`);
    }
  };

  for (const el of all) {
    const attrs = attrsOf(el);
    const control = attrs.get("data-manta-control");
    if (control === undefined) continue;
    if (!NAME.test(control)) { drop(`control name ${quoted(control)} is not [a-z][a-z0-9-]`); continue; }
    const own = labelOf(attrs.get("data-manta-label") ?? attrs.get("aria-label"));
    if (el.tagName === "select") {
      const c = choice(control);
      if (!c) continue;
      c.label ||= own;
      const stack = [...el.childNodes].reverse();
      while (stack.length) {
        const o = stack.pop();
        if (o.tagName !== "option") { if (o.childNodes) stack.push(...[...o.childNodes].reverse()); continue; }
        const a = attrsOf(o);
        const words = () => clean(textOf(o));
        addValue(c, a.get("value") ?? words(), () => a.get("data-manta-label") ?? a.get("aria-label") ?? a.get("label") ?? words(), a.get("data-manta-shows"));
      }
      continue;
    }
    const type = (attrs.get("type") ?? "").toLowerCase();
    const radio = el.tagName === "input" && type === "radio";
    const pressable = el.tagName === "button" || radio || (el.tagName === "input" && type === "button") || ["button", "radio", "tab"].includes(attrs.get("role"));
    if (!pressable || el.tagName === "a") { drop(`${control}: a <${el.tagName}> is not a select, button or radio`); continue; }
    const value = attrs.get("data-manta-value");
    const words = () => attrs.get("data-manta-label") ?? attrs.get("aria-label") ?? (clean(textOf(el)) || (radio ? wrappingLabel(el) : attrs.get("value")));
    if (value !== undefined) {
      const c = choice(control);
      if (c) addValue(c, value, words, attrs.get("data-manta-shows"));
      continue;
    }
    if (radio) { drop(`${control}: a radio needs data-manta-value`); continue; }
    if (actions.has(control)) continue;
    if (actions.size >= ACTIONS_MAX) { drop(`action ${quoted(control)}: at most ${ACTIONS_MAX} actions`); continue; }
    const shows = attrs.get("data-manta-shows");
    if (shows !== undefined && !NAME.test(shows)) drop(`${control}: result name ${quoted(shows)} is not [a-z][a-z0-9-]`);
    actions.set(control, { name: control, label: labelOf(words()), ...(shows !== undefined && NAME.test(shows) ? { shows } : {}) });
  }

  const fromBlock = new Set();
  for (const [n, spec] of Object.entries(block?.choices ?? {})) {
    const c = choice(n);
    if (!c) continue;
    fromBlock.add(n);
    c.label ||= labelOf(spec.label);
    for (const [value, v] of Object.entries(spec.values)) {
      addValue(c, value, () => v.label, v.shows);
      const kept = c.values.get(clean(value));
      // the block's words fill in for a control that only had its value
      if (kept && v.label && kept.label === kept.value) kept.label = labelOf(v.label) || kept.value;
    }
  }
  for (const [n, spec] of Object.entries(block?.actions ?? {})) {
    let a = actions.get(n);
    if (!a) {
      if (actions.size >= ACTIONS_MAX) { drop(`action ${quoted(n)}: at most ${ACTIONS_MAX} actions`); continue; }
      actions.set(n, (a = { name: n, label: "" }));
    }
    fromBlock.add(n);
    a.label = labelOf(spec.label) || a.label;
    if (spec.shows) a.shows = spec.shows;
    if (spec.when) a.when = Object.fromEntries(Object.entries(spec.when).map(([k, v]) => [k, clean(v)]));
  }

  const views = { choices: [], actions: [...actions.values()].map((a) => ({ ...a, label: a.label || a.name })) };
  for (const c of choices.values()) {
    if (!c.values.size) { drop(`${c.name}: no options in the file (list them in manta-views if the page fills them by script)`); continue; }
    views.choices.push({ name: c.name, label: c.label || c.name, values: [...c.values.values()] });
  }

  const source = (n) => (fromBlock.has(n) ? " (from manta-views)" : "");
  const lines = views.choices.map((c) => {
    const named = c.values.filter((v) => v.shows).length;
    const results = named === c.values.length ? "each names a result" : named ? `${named} name a result, the rest will be reported as "the page changed"` : 'no result named: a change will be reported as "the page changed"';
    return `- ${c.name}: ${c.values.length} option${c.values.length === 1 ? "" : "s"}${source(c.name)}, ${results}`;
  });
  for (const a of views.actions) {
    const needs = Object.entries(a.when ?? {}).map(([k, v]) => `${k} = ${quoted(v)}`).join(", ");
    lines.push(`- ${a.name} (action)${source(a.name)}: ${needs ? `needs ${needs}; ` : ""}${a.shows ? `result ${a.shows}` : "no result named"}`);
  }
  const more = dropped.size > DROPPED_MAX ? `; and ${dropped.size - DROPPED_MAX} more` : "";
  const report = [
    lines.length ? "Controls read from this page:" : "Controls read from this page: none. The page was delivered as a plain page.",
    ...lines,
    `Not read: ${dropped.size ? [...dropped].slice(0, DROPPED_MAX).join("; ") + more : "none"}`,
  ].join("\n");
  return { views: views.choices.length || views.actions.length ? views : null, report };
}
