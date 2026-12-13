// Splits the repo's root AGENTS.md into a short core, nested per-directory AGENTS.md files, on-demand notes and history, without
// rewriting a rule: the unit that moves is a BLOCK (a paragraph, a top-level list item, a heading or a fenced code block), moved
// verbatim, and `verify` proves every block of the original is in some output file. Pure: no disk, no git. The command line is
// split-agents.mjs; the map it follows is agents-split.map.json.
//
// Destinations: `core` (AGENTS.md) | `area:<dir>` (<dir>/AGENTS.md, which OpenCode loads when a file under <dir> is read) |
// `note:<name>` (docs/repo-notes/<name>.md, read on demand) | `history:<name>` (docs/history/<name>.md, never loaded).

export const MANAGED_START = "<!-- manta:knowledge:start -->\n";
const DEST = /^(core|area:[\w./-]+|note:[\w-]+|history:[\w-]+)$/;
const LIST_ITEM = /^(- |\* |\d+\. )/;
const HEADING = /^#{1,6} /;

/** Cut text into blocks. Lossless: blocks.join("") === text. Nothing inside a ``` fence starts a block. */
export function splitBlocks(text) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const blocks = [];
  let fenced = false;
  let prevBlank = true;
  for (const line of lines) {
    const blank = line.trim() === "";
    const starts = blocks.length === 0 || (!fenced && !blank && (prevBlank || HEADING.test(line) || LIST_ITEM.test(line)));
    if (starts) blocks.push(line);
    else blocks[blocks.length - 1] += line;
    if (/^\s*```/.test(line)) fenced = !fenced;
    prevBlank = blank;
  }
  return blocks;
}

/** The root AGENTS.md as `{ preamble, sections, managed }`: blocks before the first `## `, each `## ` section, and the Manta-managed tail. */
export function parseOriginal(text) {
  const at = text.indexOf(MANAGED_START);
  const main = at < 0 ? text : text.slice(0, at);
  const managed = at < 0 ? "" : text.slice(at);
  const preamble = [];
  const sections = [];
  // splitBlocks never starts a block inside a fence, so a block starting with "## " is a real heading
  for (const block of splitBlocks(main)) {
    if (block.startsWith("## ")) sections.push({ heading: block.split("\n")[0].trimEnd(), blocks: [block] });
    else (sections.at(-1)?.blocks ?? preamble).push(block);
  }
  return { preamble, sections, managed };
}

/** Deliberate wording corrections, each one stated text: the only place the split may change a word. */
export function applyEdits(text, edits = []) {
  let out = text;
  for (const { find, replace } of edits) {
    const n = out.split(find).length - 1;
    if (n === 0) throw new Error(`edit not found: "${find.slice(0, 60)}"`);
    if (n > 1) throw new Error(`edit text found ${n} times (must be once): "${find.slice(0, 60)}"`);
    out = out.replace(find, () => replace);
  }
  return out;
}

export function destPath(dest) {
  if (dest === "core") return "AGENTS.md";
  const i = dest.indexOf(":");
  const [kind, name] = [dest.slice(0, i), dest.slice(i + 1)];
  if (kind === "area") return `${name}/AGENTS.md`;
  if (kind === "note") return `docs/repo-notes/${name}.md`;
  if (kind === "history") return `docs/history/${name}.md`;
  throw new Error(`unknown destination ${dest}`);
}

function checkDest(dest) {
  if (!DEST.test(dest ?? "")) throw new Error(`destination "${dest}" is not core, area:<dir>, note:<name> or history:<name>`);
  return dest;
}

/**
 * Where every block goes. A section has a default `dest`; `rules` (matched by the start of a block's text) override it:
 * `only` moves one block, `from` moves that block and the ones after it until the next rule. A rule must match exactly one block.
 */
export function plan(parsed, map) {
  const bySection = new Map(map.sections.map((s) => [s.heading, s]));
  for (const s of map.sections) if (!parsed.sections.some((x) => x.heading === s.heading)) throw new Error(`map section "${s.heading}" is not in the original`);
  const placed = [];
  // one routing pass over a list of blocks: `dest` is the default, `rules` override it (the preamble has rules of its own: `preambleRules`)
  const route = (blocks, dest, rules, sectionHeading) => {
    let current = checkDest(dest);
    for (const rule of rules) {
      const prefix = rule.only ?? rule.from;
      checkDest(rule.dest);
      const hits = blocks.filter((b) => b.trimStart().startsWith(prefix)).length;
      if (hits !== 1) throw new Error(`rule "${prefix}" in "${sectionHeading ?? "the preamble"}" matches ${hits === 0 ? "no block" : `${hits} blocks`} (must match exactly one)`);
    }
    blocks.forEach((block, index) => {
      const rule = rules.find((r) => block.trimStart().startsWith(r.only ?? r.from));
      if (rule?.from !== undefined) current = rule.dest;
      placed.push({ block, dest: rule?.only !== undefined ? rule.dest : current, sectionHeading, index, seq: placed.length });
    });
  };
  route(parsed.preamble, map.preamble ?? "core", map.preambleRules ?? [], null);
  for (const section of parsed.sections) {
    const entry = bySection.get(section.heading);
    if (!entry) throw new Error(`section "${section.heading}" is not in the map: say where it goes`);
    route(section.blocks, entry.dest, entry.rules ?? [], section.heading);
  }
  return { placed, managed: parsed.managed };
}

const endsBlank = (b) => /\n[ \t]*\n$/.test(b);

function renderChunks(items) {
  let out = "";
  items.forEach((p, i) => {
    const first = i === 0 || items[i - 1].sectionHeading !== p.sectionHeading || items[i - 1].seq + 1 !== p.seq;
    if (first && p.sectionHeading && p.index !== 0) out += `<!-- from "${p.sectionHeading}" -->\n\n`;
    out += `${p.block.trimEnd()}\n`;
    const next = items[i + 1];
    if (endsBlank(p.block) || !next || next.seq !== p.seq + 1) out += "\n";
  });
  return out;
}

/** The notes of one area as an index list, generated from the map so the index and the files cannot drift apart. */
export function noteIndex(map, area) {
  return Object.entries(map.notes ?? {})
    .filter(([, n]) => (n.areas ?? []).includes(area))
    .map(([name, n]) => `- \`${destPath(`note:${name}`)}\` — ${n.trigger}`)
    .join("\n");
}

/** The core's lookup list, generated from the map so it cannot name a file that does not exist or miss one that does. */
export function coreIndex(map) {
  const areas = Object.keys(map.areas ?? {}).map((a) => `\`${a}/\``).join(", ");
  const notes = Object.entries(map.notes ?? {}).map(([name, n]) => `- \`${name}\` — ${n.trigger}`).join("\n");
  return `**Nested \`AGENTS.md\` files** load by themselves the first time you read a file in their directory: ${areas}.\n\n**Notes to read on demand** (\`docs/repo-notes/<name>.md\`):\n\n${notes}\n`;
}

/** The files of the split: `{ path: text }`. `coreHead` is the hand-written map that opens the core after the original's first paragraphs. */
export function render(planned, map, { coreHead = "" } = {}) {
  const byDest = new Map();
  for (const p of planned.placed) byDest.set(p.dest, [...(byDest.get(p.dest) ?? []), p]);
  const files = {};
  for (const [dest, items] of byDest) {
    if (dest === "core") {
      const pre = items.filter((p) => !p.sectionHeading);
      const rest = items.filter((p) => p.sectionHeading);
      files[destPath(dest)] = `${renderChunks(pre)}${coreHead ? `${coreHead.trimEnd()}\n\n` : ""}${renderChunks(rest)}${planned.managed}`;
      continue;
    }
    const i = dest.indexOf(":");
    const [kind, name] = [dest.slice(0, i), dest.slice(i + 1)];
    const meta = (kind === "area" ? map.areas?.[name] : kind === "note" ? map.notes?.[name] : map.history?.[name]) ?? {};
    const title = meta.title ?? name;
    const intro =
      kind === "area"
        ? `Notes for \`${name}/\`, moved out of the root AGENTS.md with the text unchanged. OpenCode loads this file when you read a file under \`${name}/\`.`
        : kind === "note"
          ? `Read this on demand: ${meta.trigger ?? "when the task touches this feature"}. Moved out of the root AGENTS.md with the text unchanged.`
          : "Background and history, moved out of the root AGENTS.md with the text unchanged. Not loaded into any session: read it only to learn why something is the way it is.";
    const index = kind === "area" ? noteIndex(map, name) : "";
    files[destPath(dest)] = `# ${title}\n\n${intro}\n\n${index ? `Notes read on demand from here:\n\n${index}\n\n` : ""}${renderChunks(items)}`;
  }
  return files;
}

/** Every block of the (edited) original must be in some output file; returns the ones that are not. */
export function verify(original, files, map) {
  const parsed = parseOriginal(applyEdits(original, map.edits));
  const have = new Map();
  for (const text of Object.values(files)) for (const b of splitBlocks(text)) have.set(b.trim(), (have.get(b.trim()) ?? 0) + 1);
  const expected = [...parsed.preamble, ...parsed.sections.flatMap((s) => s.blocks)];
  const lost = [];
  for (const block of expected) {
    const key = block.trim();
    if ((have.get(key) ?? 0) > 0) have.set(key, have.get(key) - 1);
    else lost.push(block.trim());
  }
  if (parsed.managed && !files["AGENTS.md"]?.includes(parsed.managed.trim())) lost.push(parsed.managed.trim());
  return { lost, blocks: expected.length + (parsed.managed ? 1 : 0) };
}

/** The section map as a Markdown table: each old section, where it started, its size, and where its text went (bytes per destination). */
export function sectionMap(original, planned) {
  const lineOf = new Map();
  original.split("\n").forEach((l, i) => l.startsWith("## ") && !lineOf.has(l.trimEnd()) && lineOf.set(l.trimEnd(), i + 1));
  const order = [];
  const bytes = new Map();
  for (const p of planned.placed) {
    const key = p.sectionHeading ?? "(preamble, before the first section)";
    if (!bytes.has(key)) {
      bytes.set(key, new Map());
      order.push(key);
    }
    const m = bytes.get(key);
    m.set(p.dest, (m.get(p.dest) ?? 0) + Buffer.byteLength(p.block));
  }
  const rows = order.map((key) => {
    const m = bytes.get(key);
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    const where = [...m].map(([d, n]) => `\`${destPath(d)}\` (${n})`).join(", ");
    return `| ${lineOf.get(key) ?? 1} | ${key.replace(/\|/g, "\\|")} | ${total} | ${where} |`;
  });
  if (planned.managed) {
    const at = original.split("\n").findIndex((l) => l === MANAGED_START.trim()) + 1;
    rows.push(`| ${at} | (Manta-managed "Project rules" block) | ${Buffer.byteLength(planned.managed)} | \`AGENTS.md\` (${Buffer.byteLength(planned.managed)}) |`);
  }
  return ["| Old line | Old section | Bytes | Where it went (bytes) |", "|---:|---|---:|---|", ...rows].join("\n");
}
