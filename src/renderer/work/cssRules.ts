// Test support: a stylesheet's rules, read from its source. jsdom loads no stylesheet, so the CSS tests pin the declarations by reading the file (wmChrome.test.ts, wmGlass.test.ts).

export type Rule = { media: string | null; selector: string; body: string };

/** Every rule of a stylesheet (one level of @media / @supports nesting; @keyframes and @property are kept as one rule each, selector = their prelude). */
export function parse(source: string): Rule[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  const walk = (text: string, media: string | null) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      const prelude = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth += 1;
        else if (text[j] === "}") depth -= 1;
        j += 1;
      }
      const body = text.slice(open + 1, j - 1);
      if (/^@(media|supports)/.test(prelude)) walk(body, prelude);
      else out.push({ media, selector: prelude.replace(/\s+/g, " "), body });
      i = j;
    }
  };
  walk(css, null);
  return out;
}

export const decl = (rule: Rule | undefined, prop: string): string | undefined => {
  if (!rule) return undefined;
  const m = new RegExp(`(?:^|[;\\s])${prop.replace(/[-]/g, "\\-")}\\s*:\\s*([^;]+)`).exec(rule.body);
  return m?.[1].trim();
};

export const find = (rules: Rule[], selector: string, media: string | null = null) => rules.find((r) => r.selector === selector && r.media === media);
export const must = (rules: Rule[], selector: string, media: string | null = null): Rule => {
  const r = find(rules, selector, media);
  if (!r) throw new Error(`no ${media ? `${media} ` : ""}${selector} rule`);
  return r;
};
