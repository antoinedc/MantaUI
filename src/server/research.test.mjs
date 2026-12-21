// Agents Phase 5A: the Architect's research tools (src/server/research.mjs and research/*). The transport, DNS, execFile and
// the secrets store are fakes or a loopback fixture; nothing reaches the internet.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import zlib from "node:zlib";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createResearchEngine, addressRefusal, WINDOW_CHARS } from "./research.mjs";
import { createGuardedTransport, fetchFollowing, ResearchError } from "./research/transport.mjs";
import { canonicalPost, isAntibotPage, isReadable, inScope } from "./research/reach.mjs";
import { queryRefusal, redact, searchDirs } from "./research/extra.mjs";
import { createResearchLibrary } from "./researchLibrary.mjs";
import { parseRedditEngagement } from "./research/sources/reddit.mjs";
import { youtubeVideoId, parseTranscript, formatTranscript, pickTrack, captionUrl, relativeInstant, INNERTUBE } from "./research/sources/youtube.mjs";
import { DEFAULT_ORDER, BUILTIN_SOURCES } from "../shared/researchSources.mjs";

// the research sources store's rows, as `researchSources.rows()` gives them: the user's sources first, then the built-ins in order
const rowsOf = (extras = [], disabled = []) => [
  ...extras.map((s) => ({ ...s, builtin: false, kind: s.command ? "command" : "url", enabled: !disabled.includes(s.id), private: s.private !== false })),
  ...BUILTIN_SOURCES.map((b) => ({ id: b.id, builtin: true, kind: "builtin", enabled: !disabled.includes(b.id), private: false, name: b.name, description: b.description })),
];

const html = (body, title = "A page") => `<html><head><title>${title}</title></head><body>${body}</body></html>`;
const reply = (status, headers, body) => {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
  return { status, headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])), body: buf, bytes: buf.length };
};

async function fixture({ turn = null, routes = {}, bound = true, architect = true, extras = [], disabled = [], secrets = [], exec, now, engineExtra = {} } = {}) {
  const base = await mkdtemp(join(tmpdir(), "research-test-"));
  const calls = [];
  const hop = async (req) => {
    calls.push({ url: req.url, method: req.method ?? "GET", headers: req.headers, body: req.body });
    const route = routes[req.url] ?? routes[req.url.split("?")[0]] ?? routes["*"];
    if (!route) throw new ResearchError("Couldn't reach that address", "failed");
    return typeof route === "function" ? route(req) : route;
  };
  const binds = [];
  const engine = createResearchEngine({
    bind: async (b, tool) => {
      binds.push({ b, tool });
      return bound === true ? { childSessionID: b.sessionID, architect, ...(turn ? { turnKey: turn.key, scope: turn.scope ?? "turn" } : {}) } : { refused: bound };
    },
    root: join(base, "research"),
    agentHome: join(base, "home"),
    home: join(base, "h"),
    pathEnv: join(base, "bin"),
    hop,
    sourceList: async () => rowsOf(extras, disabled),
    loadSecretsStrict: async () => {
      if (secrets === "throw") throw new Error("unreadable");
      return secrets;
    },
    exec,
    log: { warn: () => {} },
    toolsRoot: join(base, "tools", "skills"),
    ...(now ? { now } : {}),
    ...engineExtra,
  });
  return { turn, base, calls, binds, engine, root: join(base, "research"), cleanup: () => rm(base, { recursive: true, force: true }) };
}
const call = (over = {}) => ({ sessionID: "ses_child", messageID: "msg1", callID: "call1", ...over });

// Reddit and X are searched through Brave Search with the box's own key. These answers follow Brave's published response schema (the Web Search API
// reference, read 2026-12-21: `query.search_operators.applied`, `web.results[].{title,url,description,page_age,extra_snippets}`); they are not recordings,
// because this box has no key to record one with.
const BRAVE = "https://api.search.brave.com/res/v1/web/search";
const BRAVE_KEY_NAME = "BRAVE_SEARCH_API_KEY";
const BRAVE_KEY = "BSA-test-key-0123456789";
const braveSecrets = [{ key: BRAVE_KEY_NAME, scope: "shared", value: BRAVE_KEY }];
const braveResult = (url, over = {}) => ({ title: `Title of ${url}`, url, description: `Description of ${url}`, ...over });
const braveReply = (results, { applied = true, status = 200 } = {}) =>
  reply(status, { "content-type": "application/json" }, JSON.stringify({ type: "search", query: { original: "q", search_operators: { applied, sites: ["x"] } }, web: { type: "search", results } }));

test("binding refusals come back as sentences BEFORE any fetch, command or write", async () => {
  const f = await fixture({ bound: "Only the Architect, working on a task from Manta, can use this tool", routes: { "*": reply(200, { "content-type": "text/plain" }, "x") }, extras: [{ id: "bf", name: "n", description: "d", command: ["yc", "{query}"], private: true }] });
  try {
    for (const r of [await f.engine.fetch(call({ url: "https://example.com/" })), await f.engine.read(call({ sourceId: "src_0123456789abcdef" })), await f.engine.search(call({ source: "hn", query: "agents" })), await f.engine.search(call({ source: "bf", query: "agents" }))]) {
      assert.equal(r.ok, false);
      assert.match(r.error, /Only the Architect/);
    }
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.binds.map((b) => b.tool), ["research_fetch", "research_read", "research_search", "research_search"]);
    await assert.rejects(readdir(f.root), /ENOENT/, "nothing written");
  } finally {
    await f.cleanup();
  }
});

test("research_fetch: html becomes text with links inline, is stored as an immutable source of this session, and returns the first window", async () => {
  const page = html(`<h1>Heading</h1><p>Read the <a href="https://docs.example.com/x">docs</a>.</p><script>evil()</script>`, "Docs & Things");
  const f = await fixture({ routes: { "https://example.com/doc": reply(200, { "Content-Type": "text/html; charset=utf-8" }, page) } });
  try {
    const r = await f.engine.fetch(call({ url: "https://example.com/doc" }));
    assert.equal(r.ok, true, r.error);
    assert.match(r.sourceId, /^src_[0-9a-f]{16}$/);
    assert.equal(r.title, "Docs & Things");
    assert.match(r.text, /HEADING/i);
    assert.match(r.text, /docs \[https:\/\/docs\.example\.com\/x\]/);
    assert.ok(!r.text.includes("evil()"));
    assert.equal(r.nextOffset, null);
    const stored = await f.engine.getSource("ses_child", r.sourceId);
    assert.equal(stored.url, "https://example.com/doc");
    assert.equal(stored.finalUrl, "https://example.com/doc");
    assert.equal(stored.private, false);
    assert.equal(stored.text, r.text);
    // per-session isolation: another session can't read it
    assert.equal(await f.engine.getSource("ses_other", r.sourceId), null);
    assert.equal(await f.engine.getSource("../ses_child", r.sourceId), null);
    const other = await f.engine.read(call({ sessionID: "ses_other", sourceId: r.sourceId }));
    assert.equal(other.ok, false);
    assert.match(other.error, /wasn't fetched in this task/);
    assert.equal(f.calls[0].method, "GET");
  } finally {
    await f.cleanup();
  }
});

test("research_read pages a long source by sourceId and offset; a window is 40 000 characters with a note on how to go on", async () => {
  const long = "word ".repeat(30_000); // 150 000 chars
  const f = await fixture({ routes: { "https://example.com/long": reply(200, { "content-type": "text/plain" }, long) } });
  try {
    const first = await f.engine.fetch(call({ url: "https://example.com/long" }));
    assert.equal(first.text.length, WINDOW_CHARS);
    assert.equal(first.total, long.length);
    assert.equal(first.nextOffset, WINDOW_CHARS);
    assert.match(first.note, /research_read/);
    const second = await f.engine.read(call({ sourceId: first.sourceId, offset: first.nextOffset }));
    assert.equal(second.ok, true);
    assert.equal(second.text, long.slice(WINDOW_CHARS, 2 * WINDOW_CHARS));
    const last = await f.engine.read(call({ sourceId: first.sourceId, offset: 3 * WINDOW_CHARS + 1 }));
    assert.equal(last.nextOffset, null);
    assert.equal((await f.engine.read(call({ sourceId: first.sourceId, offset: -1 }))).ok, false);
    assert.equal((await f.engine.read(call({ sourceId: first.sourceId, offset: 1e9 }))).ok, false);
    assert.equal((await f.engine.read(call({ sourceId: "nonsense" }))).ok, false);
  } finally {
    await f.cleanup();
  }
});

test("research_fetch content types: plain text, markdown and JSON as is; HN item JSON as 'author: comment'; anything else refused", async () => {
  const item = { title: "Show HN: Agents", points: 120, author: "pg", url: "https://x.example.com", children: [{ author: "alice", text: "<p>Short rules <i>win</i>.</p>", children: [{ author: "bob", text: "Agreed.", children: [] }] }] };
  const f = await fixture({
    routes: {
      "https://example.com/a.md": reply(200, { "content-type": "text/markdown" }, "# Title\nbody"),
      "https://example.com/a.json": reply(200, { "content-type": "application/json" }, '{"a":1}'),
      "https://hn.algolia.com/api/v1/items/123": reply(200, { "content-type": "application/json" }, JSON.stringify(item)),
      "https://example.com/a.png": reply(200, { "content-type": "image/png" }, "PNG"),
      "https://example.com/missing": reply(404, { "content-type": "text/html" }, "nope"),
    },
  });
  try {
    assert.equal((await f.engine.fetch(call({ url: "https://example.com/a.md" }))).text, "# Title\nbody");
    assert.equal((await f.engine.fetch(call({ url: "https://example.com/a.json" }))).text, '{"a":1}');
    const hn = await f.engine.fetch(call({ url: "https://news.ycombinator.com/item?id=123" }));
    assert.equal(hn.ok, true, hn.error);
    assert.match(hn.text, /Show HN: Agents — 120 points — by pg/);
    assert.match(hn.text, /\n {2}alice: Short rules win\./);
    assert.match(hn.text, /\n {4}bob: Agreed\./);
    assert.equal(f.calls.at(-1).url, "https://hn.algolia.com/api/v1/items/123");
    assert.match((await f.engine.fetch(call({ url: "https://example.com/a.png" }))).error, /This kind of file can't be read yet/);
    assert.match((await f.engine.fetch(call({ url: "https://example.com/missing" }))).error, /status 404/);
  } finally {
    await f.cleanup();
  }
});

test("provider endpoints are reserved: a direct r.jina.ai / api.search.brave.com / s.jina.ai address, or a redirect to one, makes ZERO provider calls", async () => {
  const f = await fixture({ routes: { "https://example.com/go": reply(302, { location: "https://r.jina.ai/https://example.com/secret" }, ""), "*": reply(200, { "content-type": "text/plain" }, "ok") } });
  try {
    for (const url of ["https://r.jina.ai/https://example.com/", "https://api.search.brave.com/res/v1/web/search?q=x", "https://s.jina.ai/query", "https://sub.r.jina.ai/x"]) {
      const r = await f.engine.fetch(call({ url }));
      assert.equal(r.ok, false);
      assert.match(r.error, /Use research_search/);
    }
    assert.equal(f.calls.length, 0);
    const redirected = await f.engine.fetch(call({ url: "https://example.com/go" }));
    assert.match(redirected.error, /Use research_search/);
    assert.deepEqual(f.calls.map((c) => c.url), ["https://example.com/go"], "only the first hop was requested");
    assert.match(addressRefusal("ftp://example.com/"), /Only http and https/);
    assert.match(addressRefusal("https://user:pw@example.com/"), /username or password/);
  } finally {
    await f.cleanup();
  }
});

test("X posts are read through Jina from validated components; a Reddit post is `blocked` with zero provider calls; anything out of scope makes zero provider calls", async () => {
  const jina = (title, md) => reply(200, { "content-type": "text/plain" }, `Title: ${title}\nURL Source: https://www.reddit.com/r/x\nPublished Time: 2026-01-02\n\nMarkdown Content:\n${md}`);
  const f = await fixture({ routes: { "https://r.jina.ai/https://www.reddit.com/r/ClaudeAI/comments/abc123/nice_agents": jina("Nice agents", "A long enough post body that clearly has content, with real sentences about agents and how short rules help them. ".repeat(2)), "https://r.jina.ai/https://x.com/someone/status/1234567890123": jina("Tweet", "Short rules beat long ones, and here is a long enough tweet-thread body to count as content for the reader check. ".repeat(2)) } });
  try {
    const t = await f.engine.fetch(call({ url: "https://twitter.com/someone/status/1234567890123" }));
    assert.equal(t.ok, true, t.error);
    assert.deepEqual(f.calls.map((c) => new URL(c.url).hostname), ["api.fxtwitter.com", "r.jina.ai"], "the post reader first (not routed here), then Jina");
    const r = await f.engine.fetch(call({ url: "https://old.reddit.com/r/ClaudeAI/comments/abc123/nice_agents/" }));
    assert.deepEqual([r.ok, r.status], [false, "blocked"]);
    assert.match(r.error, /research_search with source reddit stores the text of each result/);
    assert.equal(f.calls.length, 2, "Reddit is never requested, not even through Jina");
    const before = f.calls.length;
    for (const url of [
      "https://www.reddit.com/r/ClaudeAI/", // a listing
      "https://www.reddit.com/r/ClaudeAI/comments/abc123/x/?utm=1", // a query
      "https://www.reddit.com/r/ClaudeAI/comments/abc123/x/#frag", // a fragment
      "https://user:pw@www.reddit.com/r/ClaudeAI/comments/abc123/x/", // credentials
      "http://www.reddit.com/r/ClaudeAI/comments/abc123/x/", // not https
      "https://x.com/home", // not a post
      "https://x.com/a/status/12", // too short an id
    ]) {
      const bad = await f.engine.fetch(call({ url }));
      assert.equal(bad.ok, false, url);
    }
    assert.equal(f.calls.length, before, "zero provider calls");
    assert.deepEqual(canonicalPost("https://example.com/"), { error: null });
  } finally {
    await f.cleanup();
  }
});

test("Reddit/X anti-bot pages and login walls are refused with one fixed sentence", async () => {
  const challenge = "Title: Just a moment...\n\nWarning: This page maybe requiring captcha\n\nMarkdown Content:\n## Performing security verification";
  const f = await fixture({
    routes: {
      "https://r.jina.ai/https://x.com/a/status/1234567890": reply(200, { "content-type": "text/plain" }, challenge),
      "https://r.jina.ai/https://x.com/b/status/1234567891": reply(200, { "content-type": "text/plain" }, "Title: Log in\n\nMarkdown Content:\nPlease log in to continue."),
      "https://r.jina.ai/https://x.com/c/status/1234567892": reply(403, { "content-type": "text/plain" }, "forbidden"),
    },
  });
  try {
    for (const url of ["https://x.com/a/status/1234567890", "https://x.com/b/status/1234567891", "https://x.com/c/status/1234567892"]) {
      const r = await f.engine.fetch(call({ url }));
      assert.equal(r.ok, false);
      assert.equal(r.error, "X/Reddit didn't return readable content");
    }
    assert.equal(isAntibotPage(challenge), true);
    assert.equal(isReadable({ title: "Log in", text: "Please sign in to continue" }), false);
    assert.equal(isReadable({ title: "Post", text: "Real content here, with enough words to be a post about something real and useful." }), true);
  } finally {
    await f.cleanup();
  }
});

test("inScope: a result is in a platform's scope only on its own hosts", () => {
  assert.equal(inScope("https://www.reddit.com/r/x", "reddit"), true);
  assert.equal(inScope("https://example.com/", "reddit"), false);
  assert.equal(inScope("https://notreddit.com/r/x", "reddit"), false);
  assert.equal(inScope("https://twitter.com/a/status/1", "x"), true);
});

test("research_search reddit/x: a Brave search scoped with site:, signed with the box's key; out-of-scope results dropped; nothing but search is ever requested", async () => {
  const body = braveReply([braveResult("https://www.reddit.com/r/x/comments/abc123/rules", { title: "Rules" }), braveResult("https://example.com/off", { title: "Off" })]);
  const f = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: body } });
  try {
    const r = await f.engine.search(call({ source: "reddit", query: "agent rules" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "ok");
    assert.deepEqual(r.results.map((x) => x.url), ["https://www.reddit.com/r/x/comments/abc123/rules"]);
    const sent = new URL(f.calls[0].url);
    assert.equal(f.calls[0].method, "GET");
    assert.equal(f.calls[0].headers["X-Subscription-Token"], BRAVE_KEY);
    assert.equal(sent.origin + sent.pathname, BRAVE);
    assert.equal(sent.searchParams.get("q"), "agent rules site:reddit.com");
    assert.equal(sent.searchParams.get("extra_snippets"), "true");
    assert.equal(sent.searchParams.get("result_filter"), "web");
    assert.equal(sent.searchParams.get("text_decorations"), "false");
    assert.equal(sent.searchParams.has("freshness"), false, "no window, no freshness");
    await f.engine.search(call({ source: "x", query: "agent rules" }));
    assert.equal(new URL(f.calls[1].url).searchParams.get("q"), "agent rules (site:x.com OR site:twitter.com)");
    assert.equal(f.calls.every((c) => new URL(c.url).hostname === "api.search.brave.com"), true, "no other request: X posts found none to look up");
  } finally {
    await f.cleanup();
  }
});

test("research_search reddit/x with no Brave key: `not-configured` at once, with ZERO outside calls, saying where to save the key and that no free search indexes Reddit/X any more", async () => {
  for (const secrets of [[], [{ key: BRAVE_KEY_NAME, scope: "shared", value: "   " }], [{ key: BRAVE_KEY_NAME, scope: "project", value: BRAVE_KEY }]]) {
    const f = await fixture({ secrets, routes: { "*": braveReply([braveResult("https://www.reddit.com/r/x/comments/abc123/rules")]) } });
    try {
      for (const [source, name] of [["reddit", "Reddit"], ["x", "X"]]) {
        const r = await f.engine.search(call({ source, query: "agent rules" }));
        assert.deepEqual([r.ok, r.status], [false, "not-configured"], `${source} ${JSON.stringify(secrets)}`);
        assert.match(r.error, new RegExp(`^${name} search needs a Brave Search key saved as BRAVE_SEARCH_API_KEY in Settings → Secrets; no free search engine indexes Reddit or X any more`));
        assert.ok(!/websearch/.test(r.error), "the built-in websearch is the same dead index; it is not recommended");
      }
      assert.equal(f.calls.length, 0, "no request of any kind");
    } finally {
      await f.cleanup();
    }
  }
});

test("research_search reddit/x: Brave's own refusals are told apart (401/403 the key was refused; 402/429 the monthly credit or rate limit; 504 timeout; else failed), never an empty answer", async () => {
  let code = 200;
  const f = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: () => reply(code, { "content-type": "application/json" }, JSON.stringify({ type: "ErrorResponse", error: { code: "X", status: code } })) } });
  try {
    for (const [status, expected, pattern] of [[401, "blocked", /Brave Search refused the key/], [403, "blocked", /Brave Search refused the key/], [402, "rate-limited", /Brave's monthly credit or rate limit was reached/], [429, "rate-limited", /Brave's monthly credit or rate limit was reached/], [504, "timeout", /Brave Search answered with status 504/], [500, "failed", /Brave Search answered with status 500/]]) {
      code = status;
      for (const source of ["reddit", "x"]) {
        const r = await f.engine.search(call({ source, query: `rules ${status}` }));
        assert.deepEqual([r.ok, r.status], [false, expected], `${source} ${status}`);
        assert.match(r.error, pattern);
        assert.ok(!/websearch/.test(r.error), "the built-in websearch is the same dead index; it is not recommended");
      }
    }
    // a 200 that isn't JSON is a failure too
    const g = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: reply(200, { "content-type": "text/html" }, "<html>") } });
    try {
      const r = await g.engine.search(call({ source: "reddit", query: "rules" }));
      assert.deepEqual([r.ok, r.status], [false, "failed"]);
    } finally {
      await g.cleanup();
    }
  } finally {
    await f.cleanup();
  }
});

test("research_search hn and arxiv: compact results; web is not a source; an unknown source lists the available ones; queries are checked", async () => {
  const hits = { hits: [{ title: "Agents that work", url: "https://a.example.com", points: 300, num_comments: 80, objectID: "42" }, { title: "Ask HN", url: null, points: 5, num_comments: 1, objectID: "43" }] };
  const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2602.12670v1</id><published>2026-02-01T00:00:00Z</published><title>SkillsBench:\n  skills</title><summary>${"x ".repeat(400)}</summary><author><name>A One</name></author><author><name>B Two</name></author></entry></feed>`;
  const f = await fixture({
    routes: {
      "https://hn.algolia.com/api/v1/search?query=agent%20rules&tags=story&hitsPerPage=10": reply(200, { "content-type": "application/json" }, JSON.stringify(hits)),
      "https://export.arxiv.org/api/query?search_query=all:agent%20skills&start=0&max_results=8&sortBy=relevance": reply(200, { "content-type": "application/atom+xml" }, atom),
    },
    extras: [{ id: "bookface", name: "BF", description: "d", command: ["yc", "{query}"], private: true }],
  });
  try {
    const hn = await f.engine.search(call({ source: "hn", query: "agent rules" }));
    assert.deepEqual(hn.results[0], { title: "Agents that work", url: "https://a.example.com", points: 300, comments: 80, item: "https://news.ycombinator.com/item?id=42" });
    const ax = await f.engine.search(call({ source: "arxiv", query: "agent skills" }));
    assert.equal(ax.ok, true, ax.error);
    assert.equal(ax.results[0].title, "SkillsBench: skills");
    assert.deepEqual(ax.results[0].authors, ["A One", "B Two"]);
    assert.equal(ax.results[0].date, "2026-02-01");
    assert.equal(ax.results[0].url, "https://arxiv.org/abs/2602.12670v1");
    assert.ok(ax.results[0].summary.length <= 300);
    assert.match((await f.engine.search(call({ source: "web", query: "q" }))).error, /websearch/);
    assert.match((await f.engine.search(call({ source: "nope", query: "q" }))).error, /Available: bookface, github, packages, stackoverflow, hn, reddit, arxiv, x, polymarket, youtube, bluesky, skills$/);
    assert.match((await f.engine.search(call({ source: "hn", query: "-x" }))).error, /dash/);
    assert.match((await f.engine.search(call({ source: "hn", query: "x".repeat(201) }))).error, /1 to 200/);
    assert.match((await f.engine.search(call({ source: "hn", query: "" }))).error, /1 to 200/);
  } finally {
    await f.cleanup();
  }
});

// ---- PDFs ----

// a one-page PDF with a real xref table; `text === null` makes a page with no text at all (a scan has only an image)
function makePdf(text) {
  const stream = text === null ? "" : `BT /F1 12 Tf 20 100 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("research_fetch reads a PDF: the text is extracted, stored like any source and quotable", async () => {
  const f = await fixture({ routes: { "https://papers.example.com/kohavi.pdf": reply(200, { "content-type": "application/pdf" }, makePdf("Most online experiments are underpowered and show no real effect.")) } });
  try {
    const r = await f.engine.fetch(call({ url: "https://papers.example.com/kohavi.pdf" }));
    assert.equal(r.ok, true, r.error);
    assert.match(r.sourceId, /^src_[0-9a-f]{16}$/);
    assert.match(r.text, /Most online experiments are underpowered and show no real effect\./);
    const stored = await f.engine.getSource("ses_child", r.sourceId);
    assert.equal(stored.url, "https://papers.example.com/kohavi.pdf");
    assert.equal(stored.private, false);
    assert.match(stored.text, /underpowered/);
  } finally {
    await f.cleanup();
  }
});

test("research_fetch on a PDF without a text layer (a scan) or one that is damaged says so in one sentence, and stores nothing", async () => {
  const f = await fixture({
    routes: {
      "https://papers.example.com/scan.pdf": reply(200, { "content-type": "application/pdf" }, makePdf(null)),
      "https://papers.example.com/broken.pdf": reply(200, { "content-type": "application/pdf" }, "this is not a pdf at all"),
    },
  });
  try {
    const scan = await f.engine.fetch(call({ url: "https://papers.example.com/scan.pdf" }));
    assert.equal(scan.ok, false);
    assert.match(scan.error, /no text layer/);
    assert.match(scan.error, /scan/);
    const broken = await f.engine.fetch(call({ url: "https://papers.example.com/broken.pdf" }));
    assert.equal(broken.ok, false);
    assert.match(broken.error, /PDF couldn't be read/);
    await assert.rejects(readdir(f.root), /ENOENT/, "nothing stored");
  } finally {
    await f.cleanup();
  }
});

test("transport: a PDF may be up to the PDF cap, any other page keeps the 2 MiB cap; the refusal names the cap that applied", async () => {
  const body = Buffer.alloc(300_000, 1);
  const s = await serve((req, res) => {
    res.writeHead(200, { "content-type": req.url === "/a.pdf" ? "application/pdf" : "text/plain" });
    res.end(body);
  });
  try {
    const hop = testTransport();
    const opts = { byteCap: 100_000, pdfByteCap: 400_000 };
    const pdf = await fetchFollowing(hop, `http://127.0.0.1:${s.port}/a.pdf`, opts);
    assert.equal(pdf.body.length, 300_000);
    await assert.rejects(fetchFollowing(hop, `http://127.0.0.1:${s.port}/a.txt`, opts), (e) => e.code === "too-large" && /over 98 KiB/.test(e.message));
    await assert.rejects(fetchFollowing(hop, `http://127.0.0.1:${s.port}/a.pdf`, { byteCap: 100_000, pdfByteCap: 200_000 }), (e) => e.code === "too-large" && /over 195 KiB/.test(e.message));
  } finally {
    await s.close();
  }
});

// ---- GitHub ----

const ghJson = (obj, headers = {}) => reply(200, { "content-type": "application/json; charset=utf-8", ...headers }, JSON.stringify(obj));
const repoItem = (over = {}) => ({ full_name: "acme/cro-skill", html_url: "https://github.com/acme/cro-skill", stargazers_count: 1234, pushed_at: "2026-11-02T10:00:00Z", license: { spdx_id: "MIT" }, description: "A skill for landing page reviews", topics: ["agent-skills", "cro"], ...over });

test("research_search github: repositories with name, url, stars, last push, licence and description; unauthenticated, one request, the query goes out as typed (no appended word)", async () => {
  const f = await fixture({ routes: { "*": (req) => ghJson({ items: [repoItem(), repoItem({ full_name: "x/y", html_url: "https://github.com/x/y", stargazers_count: 3, license: null, description: null, topics: [] })] }) } });
  try {
    const r = await f.engine.search(call({ source: "github", query: "landing page conversion" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.source, "github");
    assert.deepEqual(r.results[0], { title: "acme/cro-skill", url: "https://github.com/acme/cro-skill", stars: 1234, pushed: "2026-11-02", license: "MIT", description: "A skill for landing page reviews" });
    assert.deepEqual(r.results[1], { title: "x/y", url: "https://github.com/x/y", stars: 3, pushed: "2026-11-02", license: null, description: null });
    assert.equal(r.status, "ok");
    assert.equal(r.note, undefined);
    assert.equal(f.calls.length, 1);
    const u = new URL(f.calls[0].url);
    assert.equal(u.origin + u.pathname, "https://api.github.com/search/repositories");
    assert.equal(u.searchParams.get("q"), "landing page conversion", "no `skill` (or any other word) is appended to a repository search");
    assert.equal(f.calls[0].headers.Authorization, undefined);
    assert.match(f.calls[0].headers.Accept, /github/);
  } finally {
    await f.cleanup();
  }
});

test("research_search github with a shared GITHUB_TOKEN: the token goes to api.github.com only, the search is repositories only, and no redirect is followed", async () => {
  const f = await fixture({
    secrets: [{ key: "GITHUB_TOKEN", scope: "shared", value: "ghp_secretvalue" }],
    routes: {
      "*": (req) => {
        const u = new URL(req.url);
        if (u.pathname === "/search/repositories") return ghJson({ items: [repoItem()] });
        if (u.pathname === "/search/code") return ghJson({ items: [{ name: "SKILL.md", path: "skills/cro/SKILL.md", html_url: "https://github.com/acme/cro-skill/blob/main/skills/cro/SKILL.md", repository: { full_name: "acme/cro-skill", description: "A skill" } }] });
        throw new Error("unexpected");
      },
    },
  });
  try {
    const r = await f.engine.search(call({ source: "github", query: "cro" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.results.length, 1);
    assert.equal(r.note, undefined);
    assert.equal(f.calls.length, 1, "no code search for a plain repository search");
    assert.equal(f.calls[0].headers.Authorization, "Bearer ghp_secretvalue");
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ secrets: [{ key: "GITHUB_TOKEN", scope: "shared", value: "ghp_secretvalue" }], routes: { "*": reply(302, { location: "https://evil.example.com/" }, "") } });
  try {
    const r = await g.engine.search(call({ source: "github", query: "cro" }));
    assert.equal(r.ok, false);
    assert.ok(!JSON.stringify(r).includes("ghp_secretvalue"));
    assert.equal(g.calls.length, 1, "the redirect target was never asked");
  } finally {
    await g.cleanup();
  }
});

test("research_search github: a project- or session-scoped GITHUB_TOKEN is ignored; an unreadable secrets store refuses the search (fail closed)", async () => {
  const f = await fixture({ secrets: [{ key: "GITHUB_TOKEN", scope: "project", value: "ghp_nope" }], routes: { "*": ghJson({ items: [repoItem()] }) } });
  try {
    assert.equal((await f.engine.search(call({ source: "github", query: "cro" }))).ok, true);
    assert.equal(f.calls[0].headers.Authorization, undefined);
  } finally {
    await f.cleanup();
  }
  // the outside-query check reads the same store and FAILS CLOSED (AC-2.9b): an unreadable store means nothing is sent at all
  const g = await fixture({ secrets: "throw", routes: { "*": ghJson({ items: [repoItem()] }) } });
  try {
    const r = await g.engine.search(call({ source: "github", query: "cro" }));
    assert.deepEqual(r, { ok: false, status: "refused", error: "Couldn't check this query for private material; try again" });
    assert.equal(g.calls.length, 0);
  } finally {
    await g.cleanup();
  }
});

test("the skills source also lists SKILL.md files on GitHub when a shared GITHUB_TOKEN exists (code search moved here from the plain github source); a failing code search keeps the skills index and says so", async () => {
  const code = (req) => {
    const u = new URL(req.url);
    if (u.pathname === "/search/code") return ghJson({ items: [{ name: "SKILL.md", path: "skills/cro/SKILL.md", html_url: "https://github.com/acme/cro-skill/blob/main/skills/cro/SKILL.md", repository: { full_name: "acme/cro-skill", description: "A skill" } }] });
    throw new Error("unexpected");
  };
  const f = await fixture({ secrets: [{ key: "GITHUB_TOKEN", scope: "shared", value: "ghp_secretvalue" }], routes: { "*": code }, engineExtra: { exec: skillsExec([]) } });
  try {
    const r = await f.engine.search(call({ source: "skills", query: "cro" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.results[0].ref, "acme/cro-skills@landing-pages");
    assert.deepEqual(r.results.at(-1), { title: "acme/cro-skill — skills/cro/SKILL.md", url: "https://github.com/acme/cro-skill/blob/main/skills/cro/SKILL.md", description: "A skill" });
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].headers.Authorization, "Bearer ghp_secretvalue");
    assert.match(new URL(f.calls[0].url).searchParams.get("q"), /cro filename:SKILL\.md/);
  } finally {
    await f.cleanup();
  }
  const h = await fixture({ secrets: [{ key: "GITHUB_TOKEN", scope: "shared", value: "ghp_x" }], routes: { "*": reply(422, { "content-type": "application/json" }, "{}") }, engineExtra: { exec: skillsExec([]) } });
  try {
    const r = await h.engine.search(call({ source: "skills", query: "cro" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.results.length, 2, "the skills index results stand");
    assert.match(r.note, /Code search for SKILL\.md files on GitHub failed/);
  } finally {
    await h.cleanup();
  }
});

test("research_search github: the rate limit, a rejected query and an unreadable answer are told apart in fixed sentences; the query is checked first", async () => {
  const limited = await fixture({ routes: { "*": reply(403, { "x-ratelimit-remaining": "0", "content-type": "application/json" }, '{"message":"API rate limit exceeded"}') } });
  const rejected = await fixture({ routes: { "*": reply(422, { "content-type": "application/json" }, '{"message":"Validation Failed"}') } });
  const garbage = await fixture({ routes: { "*": reply(200, { "content-type": "application/json" }, "<html>") } });
  try {
    assert.match((await limited.engine.search(call({ source: "github", query: "cro" }))).error, /search limit.*minute/i);
    assert.match((await rejected.engine.search(call({ source: "github", query: "cro" }))).error, /rejected the search/);
    assert.match((await garbage.engine.search(call({ source: "github", query: "cro" }))).error, /wasn't understood/);
    assert.match((await limited.engine.search(call({ source: "github", query: "-x" }))).error, /dash/);
    assert.equal(limited.calls.length, 1);
  } finally {
    await limited.cleanup();
    await rejected.cleanup();
    await garbage.cleanup();
  }
});

test("research_fetch reads GitHub files raw: a github.com blob address is read from raw.githubusercontent.com, stored as a public source under the original address", async () => {
  const f = await fixture({
    routes: {
      "https://raw.githubusercontent.com/acme/cro-skill/main/skills/cro/SKILL.md": reply(200, { "content-type": "text/plain; charset=utf-8" }, "# CRO\nShow one primary call to action per screen."),
      "https://raw.githubusercontent.com/acme/cro-skill/main/README.md": reply(200, { "content-type": "text/plain; charset=utf-8" }, "# Readme"),
      "https://github.com/acme/cro-skill": reply(200, { "content-type": "text/html" }, html("<p>repo page</p>")),
    },
  });
  try {
    const blob = await f.engine.fetch(call({ url: "https://github.com/acme/cro-skill/blob/main/skills/cro/SKILL.md?plain=1#L3-L9" }));
    assert.equal(blob.ok, true, blob.error);
    assert.match(blob.text, /one primary call to action/);
    assert.equal(f.calls[0].url, "https://raw.githubusercontent.com/acme/cro-skill/main/skills/cro/SKILL.md");
    const stored = await f.engine.getSource("ses_child", blob.sourceId);
    assert.equal(stored.url, "https://github.com/acme/cro-skill/blob/main/skills/cro/SKILL.md?plain=1#L3-L9");
    assert.equal(stored.finalUrl, "https://raw.githubusercontent.com/acme/cro-skill/main/skills/cro/SKILL.md");
    assert.equal(stored.private, false);
    // a raw address works as is; the repository page (not a blob) is read as the page it is
    assert.equal((await f.engine.fetch(call({ url: "https://raw.githubusercontent.com/acme/cro-skill/main/README.md" }))).ok, true);
    const page = await f.engine.fetch(call({ url: "https://github.com/acme/cro-skill" }));
    assert.match(page.text, /repo page/);
    assert.equal(f.calls.at(-1).url, "https://github.com/acme/cro-skill");
  } finally {
    await f.cleanup();
  }
});

// ---- extra sources ----

const cmdSource = (over = {}) => ({ id: "bookface", name: "YC Bookface", description: "Private forum.", private: true, command: ["yc", "search", "{query}", "--json"], ...over });

async function withProgram(f, name = "yc") {
  await mkdir(join(f.base, "bin"), { recursive: true });
  await writeFile(join(f.base, "bin", name), "#!/bin/sh\n", { mode: 0o755 });
}

test("command source: the query is ONE argument (no shell); a leading dash is refused; minimal environment; stderr is never returned", async () => {
  const seen = [];
  const exec = async (file, args, opts) => {
    seen.push({ file, args, opts });
    return { stdout: "found: three posts", stderr: "SECRET-TOKEN-IN-STDERR" };
  };
  const f = await fixture({ extras: [cmdSource({ env: { YC_TOKEN: "{secret:YC_TOKEN}" } })], secrets: [{ key: "YC_TOKEN", scope: "shared", value: "tok-123456789" }], exec });
  try {
    await withProgram(f);
    const r = await f.engine.search(call({ source: "bookface", query: "; rm -rf ~ && echo $HOME" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].args, ["search", "; rm -rf ~ && echo $HOME", "--json"], "one argument, untouched");
    assert.equal(seen[0].opts.shell, false);
    assert.equal(seen[0].file, join(f.base, "bin", "yc"));
    assert.deepEqual(Object.keys(seen[0].opts.env).sort(), ["HOME", "LANG", "PATH", "YC_TOKEN"]);
    assert.equal(seen[0].opts.env.YC_TOKEN, "tok-123456789");
    assert.equal(seen[0].opts.cwd, join(f.base, "home"));
    assert.equal(seen[0].opts.timeout, 60_000);
    assert.equal(seen[0].opts.maxBuffer, 2 * 1024 * 1024);
    assert.ok(!JSON.stringify(r).includes("STDERR"));
    for (const q of ["-rf", "  --token x", "a\nb", ""]) {
      const bad = await f.engine.search(call({ source: "bookface", query: q }));
      assert.equal(bad.ok, false, JSON.stringify(q));
    }
    assert.equal(seen.length, 1, "refused queries never ran anything");
    assert.equal(queryRefusal("fine query"), null);
  } finally {
    await f.cleanup();
  }
});

test("command source failures are fixed sentences: exit code, timeout, size cap, missing program; stderr never leaks", async () => {
  const errs = [
    [Object.assign(new Error("Command failed: yc\nstderr: token=abc"), { code: 3, stderr: "token=abc" }), /The source failed \(exit 3\)/],
    [Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }), /timed out/],
    [Object.assign(new Error("big"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), /more than 2 MiB/],
  ];
  for (const [err, re] of errs) {
    const f = await fixture({ extras: [cmdSource()], exec: async () => Promise.reject(err) });
    try {
      await withProgram(f);
      const r = await f.engine.search(call({ source: "bookface", query: "q" }));
      assert.equal(r.ok, false);
      assert.match(r.error, re);
      assert.ok(!r.error.includes("token=abc"));
    } finally {
      await f.cleanup();
    }
  }
  const g = await fixture({ extras: [cmdSource()], exec: async () => ({ stdout: "x" }) });
  try {
    const r = await g.engine.search(call({ source: "bookface", query: "q" })); // no program on PATH
    assert.match(r.error, /isn't installed/);
    assert.deepEqual(searchDirs("yc", { home: "/h", pathEnv: "/a:/b" }), ["/a", "/b", "/h/.local/bin", "/h/.yc/bin"]);
  } finally {
    await g.cleanup();
  }
});

test("secrets: only SHARED ones are used; a session- or project-scoped one of the same name is ignored; missing fails closed; values are redacted", async () => {
  const exec = async () => ({ stdout: "line with tok-123456789 inside and tok-123456789 again" });
  const only = [{ key: "YC_TOKEN", scope: "session", sessionID: "ses_child", value: "session-value-1" }, { key: "YC_TOKEN", scope: "project", project: "p", value: "project-value-1" }];
  const f = await fixture({ extras: [cmdSource({ env: { YC_TOKEN: "{secret:YC_TOKEN}" } })], secrets: only, exec });
  try {
    await withProgram(f);
    const r = await f.engine.search(call({ source: "bookface", query: "q" }));
    assert.equal(r.ok, false);
    assert.equal(r.error, "The source's secret YC_TOKEN is missing");
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ extras: [cmdSource({ env: { YC_TOKEN: "{secret:YC_TOKEN}" } })], secrets: [...only, { key: "YC_TOKEN", scope: "shared", value: "tok-123456789" }], exec });
  try {
    await withProgram(g);
    const r = await g.engine.search(call({ source: "bookface", query: "q" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.text, "line with [secret] inside and [secret] again");
    assert.equal((await g.engine.getSource("ses_child", r.sourceId)).text, r.text, "redacted in what is stored too");
    assert.equal(redact("abc tok abc", new Set(["tok"])), "abc [secret] abc");
  } finally {
    await g.cleanup();
  }
  const h = await fixture({ extras: [cmdSource({ env: { YC_TOKEN: "{secret:YC_TOKEN}" } })], secrets: "throw", exec });
  try {
    await withProgram(h);
    assert.match((await h.engine.search(call({ source: "bookface", query: "q" }))).error, /Couldn't read the stored secrets/);
  } finally {
    await h.cleanup();
  }
});

test("a private source's result is stored as a private source with no URL; a public one is not marked private", async () => {
  const exec = async () => ({ stdout: "post about short rules" });
  const f = await fixture({ extras: [cmdSource(), cmdSource({ id: "pub", name: "Pub", private: false })], exec });
  try {
    await withProgram(f);
    const priv = await f.engine.search(call({ source: "bookface", query: "rules" }));
    const pub = await f.engine.search(call({ source: "pub", query: "rules" }));
    const a = await f.engine.getSource("ses_child", priv.sourceId);
    const b = await f.engine.getSource("ses_child", pub.sourceId);
    assert.equal(a.private, true);
    assert.equal(a.url, null);
    assert.equal(a.finalUrl, null);
    assert.equal(b.private, false);
    assert.match(a.title, /YC Bookface: rules/);
  } finally {
    await f.cleanup();
  }
});

const urlSource = (over = {}) => ({ id: "internal", name: "Internal", description: "d", private: true, url: "https://search.example.com/api?q={query}&limit=5", ...over });

test("url source: https origin only, the query URL-encoded; a same-origin redirect is followed without secrets; cross-origin is refused and never asked", async () => {
  const f = await fixture({
    extras: [urlSource()],
    routes: {
      "https://search.example.com/api?q=a%20%26%20b&limit=5": reply(302, { location: "https://search.example.com/v2?q=a" }, ""),
      "https://search.example.com/v2?q=a": reply(200, { "content-type": "application/json" }, '{"hits":[1]}'),
      "https://search.example.com/api?q=away&limit=5": reply(302, { location: "https://evil.example.net/x" }, ""),
      "https://search.example.com/api?q=down&limit=5": reply(302, { location: "http://search.example.com/x" }, ""),
    },
  });
  try {
    const ok = await f.engine.search(call({ source: "internal", query: "a & b" }));
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.text, '{"hits":[1]}');
    const away = await f.engine.search(call({ source: "internal", query: "away" }));
    assert.match(away.error, /another site/);
    assert.ok(!f.calls.some((c) => c.url.includes("evil.example.net")), "the second origin is never asked");
    assert.match((await f.engine.search(call({ source: "internal", query: "down" }))).error, /another site/);
  } finally {
    await f.cleanup();
  }
});

test("url source with a secret header: the secret is sent, NO redirect is followed, and the value is redacted from the output", async () => {
  const f = await fixture({
    extras: [urlSource({ headers: { Authorization: "Bearer {secret:EX_TOKEN}", Accept: "application/json" } })],
    secrets: [{ key: "EX_TOKEN", scope: "shared", value: "ex-secret-value" }],
    routes: {
      "https://search.example.com/api?q=ok&limit=5": reply(200, { "content-type": "application/json" }, '{"echo":"ex-secret-value"}'),
      "https://search.example.com/api?q=redir&limit=5": reply(302, { location: "https://search.example.com/same-origin" }, ""),
    },
  });
  try {
    const ok = await f.engine.search(call({ source: "internal", query: "ok" }));
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.text, '{"echo":"[secret]"}');
    assert.equal(f.calls[0].headers.Authorization, "Bearer ex-secret-value");
    const redir = await f.engine.search(call({ source: "internal", query: "redir" }));
    assert.match(redir.error, /isn't allowed when it uses secrets/);
    assert.equal(f.calls.length, 2, "the redirect target was never requested");
  } finally {
    await f.cleanup();
  }
});

// ---- the production transport, against a loopback fixture ----

async function serve(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}
// the filtering agent refuses loopback unless told otherwise: the fixture lives on 127.0.0.1 (allowed here), and 127.0.0.2 stays blocked
const testTransport = () => createGuardedTransport({ agentOptions: { allowIPAddressList: ["127.0.0.1"] } });

test("transport: the default agent refuses private and loopback addresses, as IP literals too", async () => {
  const s = await serve((req, res) => res.end("secret"));
  try {
    const hop = createGuardedTransport();
    for (const url of [`http://127.0.0.1:${s.port}/`, `http://127.0.0.2:${s.port}/`, "http://10.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/"]) {
      await assert.rejects(hop({ url, deadlineAt: Date.now() + 2000, bytesLeft: 1000 }), (e) => e instanceof ResearchError && e.code === "blocked" && /private and local/.test(e.message), url);
    }
  } finally {
    await s.close();
  }
});

test("transport: a redirect from an allowed host to 127.0.0.2 is refused on the new hop; the redirect target never answers", async () => {
  let reached = false;
  const s = await serve((req, res) => {
    if (req.url === "/go") {
      res.writeHead(302, { location: `http://127.0.0.2:${s.port}/inner` });
      res.end();
    } else {
      reached = true;
      res.end("inner");
    }
  });
  try {
    const hop = testTransport();
    await assert.rejects(fetchFollowing(hop, `http://127.0.0.1:${s.port}/go`), (e) => e.code === "blocked");
    assert.equal(reached, false);
  } finally {
    await s.close();
  }
});

test("transport: gzip is decoded, the byte cap counts DECODED bytes across hops, and one deadline spans every hop", async () => {
  const big = "a".repeat(300_000);
  const s = await serve((req, res) => {
    if (req.url === "/gz") {
      res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
      res.end(zlib.gzipSync(Buffer.from("hello gzip")));
    } else if (req.url === "/bomb") {
      res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
      res.end(zlib.gzipSync(Buffer.from(big))); // tiny on the wire, big decoded
    } else if (req.url === "/hop1") {
      res.writeHead(302, { location: "/hop2", "content-type": "text/plain" });
      res.end("x".repeat(60_000));
    } else if (req.url === "/hop2") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("y".repeat(60_000));
    } else if (req.url === "/slow") {
      setTimeout(() => res.end("late"), 1500);
    } else if (req.url === "/slowhop") {
      setTimeout(() => {
        res.writeHead(302, { location: "/slow" });
        res.end();
      }, 300);
    }
  });
  try {
    const hop = testTransport();
    const gz = await fetchFollowing(hop, `http://127.0.0.1:${s.port}/gz`);
    assert.equal(gz.body.toString(), "hello gzip");
    await assert.rejects(fetchFollowing(hop, `http://127.0.0.1:${s.port}/bomb`, { byteCap: 100_000 }), (e) => e.code === "too-large");
    // 60 000 bytes of the redirect body + 60 000 of the final page exceed a 100 000-byte budget shared by BOTH hops
    await assert.rejects(fetchFollowing(hop, `http://127.0.0.1:${s.port}/hop1`, { byteCap: 100_000 }), (e) => e.code === "too-large");
    const ok = await fetchFollowing(hop, `http://127.0.0.1:${s.port}/hop1`, { byteCap: 200_000 });
    assert.equal(ok.body.length, 60_000);
    assert.equal(ok.redirects, 1);
    const t0 = Date.now();
    await assert.rejects(fetchFollowing(hop, `http://127.0.0.1:${s.port}/slowhop`, { deadlineMs: 700 }), (e) => e.code === "timeout");
    assert.ok(Date.now() - t0 < 1400, "the deadline is for the whole chain, not per hop");
  } finally {
    await s.close();
  }
});

test("transport: at most five redirects", async () => {
  const s = await serve((req, res) => {
    const n = Number(req.url.slice(1)) || 0;
    res.writeHead(302, { location: `/${n + 1}` });
    res.end();
  });
  try {
    await assert.rejects(fetchFollowing(testTransport(), `http://127.0.0.1:${s.port}/0`), /redirected too many times/);
    const calls = [];
    await assert.rejects(fetchFollowing(async (r) => (calls.push(r.url), { status: 302, headers: { location: "/n" }, body: Buffer.alloc(0), bytes: 0 }), "https://a.example.com/"), /too many times/);
    assert.equal(calls.length, 6, "the first request plus five redirects");
  } finally {
    await s.close();
  }
});

test("store sweep: sessions untouched for 30 days go; over the cap the OLDEST sessions go first", async () => {
  const f = await fixture();
  try {
    const day = 24 * 60 * 60 * 1000;
    const make = async (name, bytes, ageDays) => {
      await mkdir(join(f.root, name), { recursive: true });
      const file = join(f.root, name, "src_0000000000000001.json");
      await writeFile(file, "x".repeat(bytes));
      const t = new Date(Date.now() - ageDays * day);
      await utimes(file, t, t);
    };
    await make("ses_old", 10, 31);
    await make("ses_a", 1000, 3);
    await make("ses_b", 1000, 2);
    await make("ses_c", 1000, 1);
    await mkdir(join(f.root, "not a session"), { recursive: true });
    assert.deepEqual((await f.engine.sweep()).removed, 1);
    assert.deepEqual((await readdir(f.root)).sort(), ["not a session", "ses_a", "ses_b", "ses_c"]);
    assert.equal((await f.engine.sweep({ maxBytes: 2500 })).removed, 1);
    assert.deepEqual((await readdir(f.root)).sort(), ["not a session", "ses_b", "ses_c"]);
    assert.equal((await readFile(join(f.root, "ses_b", "src_0000000000000001.json"), "utf-8")).length, 1000);
  } finally {
    await f.cleanup();
  }
});

// ---- every agent may research, and every enabled source (the user's too) is theirs; `skills` stays the Architect's ----

test("AC-2.4: an agent that is not the Architect searches a user source (Bookface) and the base sources; the command runs", async () => {
  let ran = 0;
  const f = await fixture({
    architect: false,
    extras: [{ id: "bookface", name: "BF", description: "d", command: ["yc", "{query}"], private: true }],
    exec: async () => ((ran += 1), { stdout: "forum text" }),
    routes: {
      "https://example.com/": reply(200, { "content-type": "text/html" }, html("<p>Hello</p>")),
      "https://hn.algolia.com/api/v1/search?query=agents&tags=story&hitsPerPage=10": reply(200, { "content-type": "application/json" }, JSON.stringify({ hits: [{ title: "T", url: "https://t.example", points: 3, num_comments: 1, objectID: "1" }] })),
    },
  });
  try {
    await withProgram(f, "yc");
    const page = await f.engine.fetch(call({ url: "https://example.com/" }));
    assert.equal(page.ok, true);
    assert.equal((await f.engine.read(call({ sourceId: page.sourceId }))).ok, true);
    assert.equal((await f.engine.search(call({ source: "hn", query: "agents" }))).ok, true);
    const extra = await f.engine.search(call({ source: "bookface", query: "agents" }));
    assert.equal(extra.ok, true, extra.error);
    assert.equal(ran, 1, "the user's source ran for a non-Architect");
    assert.equal((await f.engine.getSource("ses_child", extra.sourceId)).private, true, "stored private");
    assert.deepEqual(f.binds.map((b) => b.tool), ["research_fetch", "research_read", "research_search", "research_search"]);
  } finally {
    await f.cleanup();
  }
});

test("a binding that does not say the caller is the Architect reaches user sources but never `skills`", async () => {
  let ran = 0;
  const base = await mkdtemp(join(tmpdir(), "research-test-"));
  try {
    const engine = createResearchEngine({
      bind: async (b) => ({ childSessionID: b.sessionID }),
      root: join(base, "research"),
      sourceList: async () => rowsOf([{ id: "bf", name: "n", description: "d", command: ["yc", "{query}"], private: true }]),
      exec: async () => ((ran += 1), { stdout: "x" }),
      home: join(base, "h"),
      agentHome: join(base, "home"),
      pathEnv: join(base, "bin"),
      log: { warn: () => {} },
    });
    await mkdir(join(base, "bin"), { recursive: true });
    await writeFile(join(base, "bin", "yc"), "#!/bin/sh\n", { mode: 0o755 });
    assert.equal((await engine.search(call({ source: "bf", query: "agents" }))).ok, true);
    assert.equal(ran, 1);
    const skills = await engine.search(call({ source: "skills", query: "agents" }));
    assert.equal(skills.ok, false);
    assert.match(skills.error, /Unknown source "skills"/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("AC-1.5 / FR-007: a source that is turned off is refused with its sentence before anything runs; an unknown one lists the enabled ids in priority order", async () => {
  let ran = 0;
  const f = await fixture({ architect: false, extras: [{ id: "bookface", name: "BF", description: "d", command: ["yc", "{query}"], private: true }], disabled: ["bookface", "hn", "web"], exec: async () => ((ran += 1), { stdout: "x" }) });
  try {
    await withProgram(f, "yc");
    const off = await f.engine.search(call({ source: "bookface", query: "agents" }));
    assert.deepEqual(off, { ok: false, status: "refused", error: 'The source "bookface" is turned off in Settings → Research sources' });
    assert.equal((await f.engine.search(call({ source: "hn", query: "agents" }))).error, 'The source "hn" is turned off in Settings → Research sources');
    assert.equal((await f.engine.search(call({ source: "web", query: "agents" }))).error, 'The source "web" is turned off in Settings → Research sources');
    const unknown = await f.engine.search(call({ source: "nope", query: "agents" }));
    assert.equal(unknown.error, 'Unknown source "nope". Available: github, packages, stackoverflow, reddit, arxiv, x, polymarket, youtube, bluesky');
    assert.equal(ran, 0);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ architect: true });
  try {
    assert.equal((await g.engine.search(call({ source: "nope", query: "q" }))).error, "Unknown source \"nope\". Available: github, packages, stackoverflow, hn, reddit, arxiv, x, polymarket, youtube, bluesky, skills");
    assert.equal((await g.engine.search(call({ source: "web", query: "q" }))).error, "Use the built-in websearch for the web");
  } finally {
    await g.cleanup();
  }
});

// ---- Architect v2 Stage 2 (spec §4.2): searches are recorded per session; the `skills` source is the Architect's ----

const HN_URL = "https://hn.algolia.com/api/v1/search?query=agents&tags=story&hitsPerPage=10";
const hnReply = reply(200, { "content-type": "application/json" }, JSON.stringify({ hits: [{ title: "T", url: "https://t.example/post", points: 3, num_comments: 1, objectID: "77" }] }));
const SKILLS_OUT = "\nInstall with npx skills add <owner/repo@skill>\n\nacme/cro-skills@landing-pages 12.5K installs\n\u2514 https://skills.sh/acme/cro-skills/landing-pages\n\nother/repo@thing 300 installs\n\u2514 https://skills.sh/other/repo/thing\n";
const skillsExec = (runs) => async (file, args, opts) => {
  runs.push({ file, args, opts });
  if (file === "npm") {
    const prefix = args[args.indexOf("--prefix") + 1];
    await mkdir(join(prefix, "node_modules", "skills", "bin"), { recursive: true });
    await writeFile(join(prefix, "node_modules", "skills", "package.json"), JSON.stringify({ name: "skills", version: "1.9.1" }));
    await writeFile(join(prefix, "node_modules", "skills", "bin", "cli.mjs"), "//");
    return { stdout: "" };
  }
  return { stdout: SKILLS_OUT };
};

test("searchesOf: every research_search call is stored per child session as {source, query, refs}; a failed search and another session leave nothing", async () => {
  const f = await fixture({ routes: { [HN_URL]: hnReply, "https://hn.algolia.com/api/v1/search?query=boom&tags=story&hitsPerPage=10": reply(500, {}, "no") } });
  try {
    assert.deepEqual(await f.engine.searchesOf("ses_child"), []);
    assert.equal((await f.engine.search(call({ source: "hn", query: "agents" }))).ok, true);
    assert.equal((await f.engine.search(call({ source: "hn", query: "boom" }))).ok, false);
    const list = await f.engine.searchesOf("ses_child");
    assert.equal(list.length, 1);
    assert.equal(list[0].source, "hn");
    assert.equal(list[0].query, "agents");
    assert.deepEqual([...list[0].refs].sort(), ["https://news.ycombinator.com/item?id=77", "https://t.example/post"]);
    assert.deepEqual(await f.engine.searchesOf("ses_other"), []);
    assert.deepEqual(await f.engine.searchesOf("../ses_child"), []);
    // the search record sits beside the sources and never counts as one
    assert.equal(await f.engine.getSource("ses_child", "searches"), null);
  } finally {
    await f.cleanup();
  }
});

test("searchesOf: github results are recorded by repository name and address; searches accumulate in order", async () => {
  const repos = JSON.stringify({ items: [{ full_name: "acme/cro-skills", html_url: "https://github.com/acme/cro-skills", stargazers_count: 5, pushed_at: "2026-11-01T00:00:00Z", license: { spdx_id: "MIT" } }] });
  const f = await fixture({ routes: { "*": reply(200, { "content-type": "application/json" }, repos) } });
  try {
    await f.engine.search(call({ source: "github", query: "cro skill" }));
    await f.engine.search(call({ source: "github", query: "second" }));
    const list = await f.engine.searchesOf("ses_child");
    assert.deepEqual(list.map((s) => s.query), ["cro skill", "second"]);
    assert.ok(list[0].refs.includes("acme/cro-skills"));
    assert.ok(list[0].refs.includes("https://github.com/acme/cro-skills"));
  } finally {
    await f.cleanup();
  }
});

test("the skills source: the Architect gets owner/repo@skill, installs and the skills.sh address; the search is recorded with those refs (the ref, its repository and the address)", async () => {
  const runs = [];
  const f = await fixture({ engineExtra: { exec: skillsExec(runs) } });
  try {
    const r = await f.engine.search(call({ source: "skills", query: "landing pages" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.source, "skills");
    assert.deepEqual(r.results[0], { ref: "acme/cro-skills@landing-pages", repo: "acme/cro-skills", skill: "landing-pages", installs: 12_500, url: "https://skills.sh/acme/cro-skills/landing-pages" });
    assert.deepEqual(runs.map((x) => x.file === "npm" ? "npm" : x.args.slice(1)), ["npm", ["find", "--", "landing pages"]]);
    const [rec] = await f.engine.searchesOf("ses_child");
    assert.equal(rec.source, "skills");
    for (const ref of ["acme/cro-skills@landing-pages", "acme/cro-skills", "https://skills.sh/acme/cro-skills/landing-pages", "other/repo@thing"]) assert.ok(rec.refs.includes(ref), ref);
  } finally {
    await f.cleanup();
  }
});

test("the skills source refuses a query that starts with a dash before anything is installed or run, and is listed among the Architect's sources", async () => {
  const runs = [];
  const f = await fixture({ engineExtra: { exec: skillsExec(runs) } });
  try {
    const r = await f.engine.search(call({ source: "skills", query: "-rf /" }));
    assert.equal(r.ok, false);
    assert.match(r.error, /dash/);
    assert.equal(runs.length, 0);
    assert.deepEqual(await f.engine.searchesOf("ses_child"), []);
    const unknown = await f.engine.search(call({ source: "nope", query: "q" }));
    assert.match(unknown.error, /Available: github, packages, stackoverflow, hn, reddit, arxiv, x, polymarket, youtube, bluesky, skills$/);
  } finally {
    await f.cleanup();
  }
});

test("a specialist that isn't the Architect has no skills source: unknown, nothing installed or run", async () => {
  const runs = [];
  const f = await fixture({ architect: false, engineExtra: { exec: skillsExec(runs) } });
  try {
    const r = await f.engine.search(call({ source: "skills", query: "landing pages" }));
    assert.equal(r.ok, false);
    assert.match(r.error, /Unknown source "skills"\. Available: github, packages, stackoverflow, hn, reddit, arxiv, x, polymarket, youtube, bluesky$/);
    assert.equal(runs.length, 0);
  } finally {
    await f.cleanup();
  }
});

// ---- the research layer: new built-in sources, throttles, the 10-minute answer cache, the outside-query check ----

const json = (v) => reply(200, { "content-type": "application/json" }, JSON.stringify(v));
const DEPS = "https://api.deps.dev/v3/systems";
const depsPackage = (system, name, versions) => ({ packageKey: { system, name }, versions: versions.map(([version, publishedAt, isDefault = false, isDeprecated = false]) => ({ versionKey: { system, name, version }, publishedAt, isDefault, isDeprecated, deprecatedReason: "" })) });

test("packages: `<system>:<name>` reads deps.dev — the default version, its licence, advisories, deprecation, links and the newest versions", async () => {
  const f = await fixture({
    routes: {
      [`${DEPS}/NPM/packages/react`]: json(depsPackage("NPM", "react", [["18.3.1", "2024-04-26T00:00:00Z"], ["19.1.0", "2025-03-28T19:59:42Z", true], ["19.2.0-rc.1", "2025-09-01T00:00:00Z"], ["17.0.2", "2021-03-22T00:00:00Z"]])),
      [`${DEPS}/NPM/packages/react/versions/19.1.0`]: json({ versionKey: { system: "NPM", name: "react", version: "19.1.0" }, publishedAt: "2025-03-28T19:59:42Z", isDefault: true, isDeprecated: false, licenses: ["MIT"], advisoryKeys: [{ id: "GHSA-aaaa" }], links: [{ label: "HOMEPAGE", url: "https://react.dev/" }, { label: "SOURCE_REPO", url: "git+https://github.com/facebook/react.git" }] }),
    },
  });
  try {
    const r = await f.engine.search(call({ source: "packages", query: "npm:react" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.source, "packages");
    assert.deepEqual(r.results[0], {
      title: "npm:react",
      url: "https://deps.dev/npm/react",
      version: "19.1.0",
      date: "2025-03-28",
      license: "MIT",
      deprecated: false,
      advisories: 1,
      homepage: "https://react.dev/",
      repo: "https://github.com/facebook/react",
      recent: [{ version: "19.2.0-rc.1", date: "2025-09-01" }, { version: "19.1.0", date: "2025-03-28" }, { version: "18.3.1", date: "2024-04-26" }, { version: "17.0.2", date: "2021-03-22" }],
    });
    assert.deepEqual(f.calls.map((c) => c.url), [`${DEPS}/NPM/packages/react`, `${DEPS}/NPM/packages/react/versions/19.1.0`]);
    // the search is recorded with the package address (what a later claim "I saw it in a result" is checked against)
    assert.ok((await f.engine.searchesOf("ses_child"))[0].refs.includes("https://deps.dev/npm/react"));
  } finally {
    await f.cleanup();
  }
});

test("packages: every ecosystem maps to its deps.dev system and the name is one encoded path word; a missing package is a sentence", async () => {
  const f = await fixture({ routes: { "*": reply(404, {}, "{}") } });
  try {
    for (const [query, url] of [["pypi:requests", `${DEPS}/PYPI/packages/requests`], ["go:github.com/gin-gonic/gin", `${DEPS}/GO/packages/github.com%2Fgin-gonic%2Fgin`], ["maven:org.slf4j:slf4j-api", `${DEPS}/MAVEN/packages/org.slf4j%3Aslf4j-api`], ["cargo:serde", `${DEPS}/CARGO/packages/serde`], ["nuget:Newtonsoft.Json", `${DEPS}/NUGET/packages/Newtonsoft.Json`], ["rubygems:rails", `${DEPS}/RUBYGEMS/packages/rails`], ["NPM:@types/node", `${DEPS}/NPM/packages/%40types%2Fnode`]]) {
      f.calls.length = 0;
      const r = await f.engine.search(call({ source: "packages", query }));
      assert.equal(r.ok, false, query);
      assert.match(r.error, /No package .* found/, query);
      assert.equal(f.calls[0].url, url, query);
    }
  } finally {
    await f.cleanup();
  }
});

test("packages: a bare word searches the npm registry (keyless); results carry version, date, licence, weekly downloads", async () => {
  const f = await fixture({
    routes: {
      "https://registry.npmjs.org/-/v1/search?text=job%20queue&size=8": json({ objects: [{ downloads: { weekly: 1374531, monthly: 1 }, package: { name: "graphile-worker", version: "0.18.0", description: "Job queue for PostgreSQL", license: "MIT", date: "2026-09-08T16:06:26.479Z", links: { npm: "https://www.npmjs.com/package/graphile-worker" } } }] }),
    },
  });
  try {
    const r = await f.engine.search(call({ source: "packages", query: "job queue" }));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.results[0], { title: "npm:graphile-worker", url: "https://www.npmjs.com/package/graphile-worker", version: "0.18.0", date: "2026-09-08", license: "MIT", weeklyDownloads: 1374531, description: "Job queue for PostgreSQL" });
  } finally {
    await f.cleanup();
  }
});

const SE = (q) => `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(q)}&site=stackoverflow&pagesize=8`;
const seItems = [{ title: "How do I use &quot;pg-boss&quot; &amp; retries?", link: "https://stackoverflow.com/questions/1/x", score: 12, answer_count: 3, is_answered: true, accepted_answer_id: 9, creation_date: 1_684_229_940, tags: ["postgresql", "queue"] }, { title: "Plain", link: "https://stackoverflow.com/questions/2/y", score: 0, answer_count: 0, is_answered: false, creation_date: 1_556_231_712, tags: [] }];

test("stackoverflow: the Stack Exchange API; entities decoded, score / answers / accepted / date / tags, links to the question", async () => {
  const f = await fixture({ routes: { [SE("pg queue")]: json({ items: seItems, quota_max: 300, quota_remaining: 298 }) } });
  try {
    const r = await f.engine.search(call({ source: "stackoverflow", query: "pg queue" }));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.results[0], { title: 'How do I use "pg-boss" & retries?', url: "https://stackoverflow.com/questions/1/x", score: 12, answers: 3, accepted: true, date: "2023-05-16", tags: ["postgresql", "queue"] });
    assert.equal(r.results[1].accepted, false);
    assert.ok((await f.engine.searchesOf("ses_child"))[0].refs.includes("https://stackoverflow.com/questions/1/x"));
  } finally {
    await f.cleanup();
  }
});

test("stackoverflow: stops for the day at quota 0, honours `backoff`, and says what to do instead", async () => {
  let t = Date.UTC(2026, 10, 28, 10, 0, 0);
  const replies = [json({ items: seItems, quota_remaining: 5, backoff: 30 }), json({ items: seItems, quota_remaining: 0 }), json({ items: seItems, quota_remaining: 300 })];
  const f = await fixture({ now: () => t, routes: { "*": () => replies.shift() } });
  try {
    assert.equal((await f.engine.search(call({ source: "stackoverflow", query: "one" }))).ok, true);
    const paused = await f.engine.search(call({ source: "stackoverflow", query: "two" }));
    assert.equal(paused.ok, false);
    assert.match(paused.error, /Stack Overflow asked for a pause; try again in 30 seconds/);
    assert.equal(f.calls.length, 1, "no request during the backoff");
    t += 31_000;
    assert.equal((await f.engine.search(call({ source: "stackoverflow", query: "two" }))).ok, true);
    const spent = await f.engine.search(call({ source: "stackoverflow", query: "three" }));
    assert.equal(spent.error, "Stack Overflow's free daily limit was reached; use websearch with site:stackoverflow.com");
    assert.equal(f.calls.length, 2);
    t = Date.UTC(2026, 10, 29, 0, 0, 1); // the next UTC day
    assert.equal((await f.engine.search(call({ source: "stackoverflow", query: "three" }))).ok, true);
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ routes: { "*": reply(400, { "content-type": "application/json" }, JSON.stringify({ error_id: 502, error_name: "throttle_violation", error_message: "too many requests from this IP" })) } });
  try {
    assert.match((await g.engine.search(call({ source: "stackoverflow", query: "x" }))).error, /Stack Overflow asked for a pause/);
  } finally {
    await g.cleanup();
  }
});

test("throttles: arXiv is one request per 3 s and GitHub ten per minute, box-wide (p-throttle); a queue that is already long is a refusal, not a wait", async () => {
  const made = [];
  const makeThrottle = (opts) => {
    const wrapper = (fn) => {
      const t = (...args) => {
        t.runs += 1;
        return fn(...args);
      };
      t.runs = 0;
      t.queueSize = 0;
      made.push({ opts, t });
      return t;
    };
    return wrapper;
  };
  const f = await fixture({
    engineExtra: { makeThrottle },
    routes: {
      "https://export.arxiv.org/api/query?search_query=all:q&start=0&max_results=8&sortBy=relevance": reply(200, { "content-type": "application/atom+xml" }, `<feed xmlns="http://www.w3.org/2005/Atom"></feed>`),
      "*": json({ items: [] }),
    },
  });
  try {
    assert.equal((await f.engine.search(call({ source: "arxiv", query: "q" }))).ok, true);
    assert.equal((await f.engine.search(call({ source: "github", query: "q" }))).ok, true);
    // the first made with a given limit is the one asked about (YouTube's search is also 10 / min: it is made after GitHub's)
    const byOpts = Object.fromEntries([...made].reverse().map((m) => [`${m.opts.limit}/${m.opts.interval}`, m]));
    assert.ok(byOpts["1/3000"], "arxiv: 1 request / 3 s");
    assert.ok(byOpts["10/60000"], "github: 10 / min");
    assert.equal(byOpts["1/3000"].opts.strict, true);
    assert.ok(byOpts["1/3000"].t.runs >= 1 && byOpts["10/60000"].t.runs >= 1, "the requests went through the throttles");
    byOpts["10/60000"].t.queueSize = 5;
    const refused = await f.engine.search(call({ source: "github", query: "other" }));
    assert.equal(refused.ok, false);
    assert.match(refused.error, /GitHub's search limit was reached/);
  } finally {
    await f.cleanup();
  }
});

test("an identical query to the same built-in source within 10 minutes returns the stored answer (one request); after 10 minutes it asks again", async () => {
  let t = 1_800_000_000_000;
  const f = await fixture({ now: () => t, routes: { [HN_URL]: hnReply } });
  try {
    const a = await f.engine.search(call({ source: "hn", query: "agents" }));
    const b = await f.engine.search(call({ sessionID: "ses_other", source: "hn", query: "agents" }));
    assert.deepEqual(b.results, a.results);
    assert.equal(f.calls.length, 1);
    assert.equal((await f.engine.searchesOf("ses_other")).length, 1, "the second session still records its own search");
    t += 10 * 60_000 + 1;
    await f.engine.search(call({ source: "hn", query: "agents" }));
    assert.equal(f.calls.length, 2);
  } finally {
    await f.cleanup();
  }
});

// ---- AC-2.8: the outside-query check runs before any request ----

const SECRET = "sk-live-9f2c41ab77d0e3158c";
const OUTSIDE = "This query would send private material to an outside source; rephrase it in general terms, or use a private source";

test("AC-2.8: research_search to an outside source refuses a secret in the query BEFORE any request; a private source accepts the same query", async () => {
  const seen = [];
  const f = await fixture({
    secrets: [{ key: "K", scope: "shared", value: SECRET }],
    extras: [{ id: "bookface", name: "BF", description: "d", command: ["yc", "{query}"], private: true }, { id: "pubsrc", name: "Pub", description: "d", url: "https://search.example.com/api?q={query}", private: false }],
    exec: async (file, args) => (seen.push(args), { stdout: "private answer" }),
    routes: { "*": json({ hits: [] }) },
  });
  try {
    await withProgram(f, "yc");
    for (const source of ["hn", "arxiv", "github", "packages", "stackoverflow", "reddit", "x", "pubsrc"]) {
      const r = await f.engine.search(call({ source, query: `queue library for ${SECRET}` }));
      assert.deepEqual(r, { ok: false, status: "refused", error: OUTSIDE }, source);
    }
    assert.equal(f.calls.length, 0, "nothing was requested");
    const priv = await f.engine.search(call({ source: "bookface", query: `queue library for ${SECRET}` }));
    assert.equal(priv.ok, true, priv.error);
    assert.equal(seen.length, 1);
    assert.deepEqual(await f.engine.searchesOf("ses_child").then((l) => l.map((x) => x.source)), ["bookface"], "a refused search is not recorded");
  } finally {
    await f.cleanup();
  }
});

test("AC-2.8: a url source's whole built address is checked (a secret in its path is refused), and so is research_fetch's whole URL", async () => {
  const f = await fixture({
    secrets: [{ key: "K", scope: "shared", value: SECRET }],
    extras: [{ id: "pubsrc", name: "Pub", description: "d", url: "https://search.example.com/api?q={query}", private: false }],
    routes: { "*": reply(200, { "content-type": "text/plain" }, "ok") },
  });
  try {
    assert.deepEqual(await f.engine.fetch(call({ url: `https://example.com/docs/${SECRET}/plans` })), { ok: false, status: "refused", error: OUTSIDE });
    assert.deepEqual(await f.engine.fetch(call({ url: "https://example.com/u/jane.doe%40halvorsen.no/" })), { ok: false, status: "refused", error: OUTSIDE });
    assert.deepEqual(await f.engine.fetch(call({ url: "https://example.com/search/billing.int.kestrel.lan/plans" })), { ok: false, status: "refused", error: OUTSIDE });
    assert.equal(f.calls.length, 0);
    assert.equal((await f.engine.fetch(call({ url: "https://example.com/docs/pricing" }))).ok, true);
    assert.equal(f.calls.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("AC-2.8: the check also sees the task's folder and 6+ words copied from a private answer stored in this session", async () => {
  const f = await fixture({
    extras: [{ id: "bookface", name: "BF", description: "d", command: ["yc", "{query}"], private: true }],
    exec: async () => ({ stdout: "Halvorsen Freight signed a forty million dollar deal for the Kestrel queue rewrite" }),
    engineExtra: { folderOf: async (sid) => (sid === "ses_child" ? "/work/acme-secret-project" : null) },
    routes: { "*": json({ hits: [] }) },
  });
  try {
    await withProgram(f, "yc");
    assert.equal((await f.engine.search(call({ source: "bookface", query: "what did we sign" }))).ok, true);
    assert.deepEqual(await f.engine.search(call({ source: "hn", query: "signed a forty million dollar deal for the Kestrel" })), { ok: false, status: "refused", error: OUTSIDE });
    assert.deepEqual(await f.engine.search(call({ source: "hn", query: "is /work/acme-secret-project a monorepo" })), { ok: false, status: "refused", error: OUTSIDE });
    assert.equal((await f.engine.search(call({ sessionID: "ses_other", source: "hn", query: "signed a forty million dollar deal for the Kestrel" }))).ok, true, "another session's private answers don't count");
    assert.equal(f.calls.length, 1);
  } finally {
    await f.cleanup();
  }
});

test("#216: the verbatim test reads only private sources — a public source is never re-read on later checks, whether this process stored it or an earlier one did", async () => {
  const { default: fsp } = await import("node:fs/promises");
  const reads = [];
  const countingFs = { ...fsp, readFile: async (p, ...rest) => (reads.push(String(p)), fsp.readFile(p, ...rest)) };
  const f = await fixture({
    extras: [{ id: "bookface", name: "BF", description: "d", command: ["yc", "{query}"], private: true }],
    exec: async () => ({ stdout: "Halvorsen Freight signed a forty million dollar deal for the Kestrel queue rewrite" }),
    routes: { "*": reply(200, { "content-type": "text/plain" }, "a public page") },
    engineExtra: { fs: countingFs },
  });
  const longQuery = "signed a forty million dollar deal for the Kestrel";
  const srcReads = () => reads.filter((p) => /src_[0-9a-f]{16}\.json$/.test(p));
  try {
    await withProgram(f, "yc");
    for (const n of [1, 2, 3]) assert.equal((await f.engine.fetch(call({ url: `https://example.com/page${n}` }))).ok, true);
    assert.equal((await f.engine.search(call({ source: "bookface", query: "what did we sign" }))).ok, true);
    const storedIds = (await readdir(join(f.root, "ses_child"))).filter((n) => n.startsWith("src_"));
    assert.equal(storedIds.length, 4);
    reads.length = 0;
    const refused = await f.engine.outsideCheck({ sessionID: "ses_child", tool: "websearch", input: { query: longQuery } });
    assert.deepEqual(refused, { ok: false, error: OUTSIDE }, "the private answer is still compared against");
    assert.equal(srcReads().length, 1, `only the private source is read, got ${srcReads().join(", ")}`);

    // a later process (a restart): it reads each public source once to learn it is public, then never again
    const g = createResearchEngine({ bind: async (b) => ({ childSessionID: b.sessionID, architect: true }), root: f.root, fs: countingFs, hop: async () => reply(200, {}, ""), loadSecretsStrict: async () => [], log: { warn: () => {} } });
    reads.length = 0;
    assert.deepEqual(await g.outsideCheck({ sessionID: "ses_child", tool: "websearch", input: { query: longQuery } }), { ok: false, error: OUTSIDE });
    assert.equal(srcReads().length, 4, "first check after a restart classifies every stored source");
    reads.length = 0;
    assert.deepEqual(await g.outsideCheck({ sessionID: "ses_child", tool: "websearch", input: { query: longQuery } }), { ok: false, error: OUTSIDE });
    assert.equal(srcReads().length, 1, "then only the private source");
  } finally {
    await f.cleanup();
  }
});

test("AC-2.9b: when the check can't be made the call is refused and nothing is sent", async () => {
  const f = await fixture({ secrets: "throw", routes: { "*": json({ hits: [] }) } });
  try {
    const s = await f.engine.search(call({ source: "hn", query: "queue library" }));
    assert.deepEqual(s, { ok: false, status: "refused", error: "Couldn't check this query for private material; try again" });
    assert.deepEqual(await f.engine.fetch(call({ url: "https://example.com/" })), { ok: false, status: "refused", error: "Couldn't check this query for private material; try again" });
    assert.equal(f.calls.length, 0);
  } finally {
    await f.cleanup();
  }
});

test("the engine's own check is what the HTTP route calls (outsideCheck): clean ok, secret refused, never throws", async () => {
  const f = await fixture({ secrets: [{ key: "K", scope: "shared", value: SECRET }] });
  try {
    assert.deepEqual(await f.engine.outsideCheck({ sessionID: "ses_child", tool: "websearch", input: { query: "postgres queue library" } }), { ok: true });
    assert.deepEqual(await f.engine.outsideCheck({ sessionID: "ses_child", tool: "webfetch", input: { url: `https://x.example.com/${SECRET}` } }), { ok: false, error: OUTSIDE });
    assert.equal((await f.engine.outsideCheck(null)).ok, false);
  } finally {
    await f.cleanup();
  }
});

// ---- Test (AC-1.10): runs a source without storing anything ----

test("testSource runs a source and reports a count and the first result; nothing is stored, recorded or cached", async () => {
  const f = await fixture({ routes: { [HN_URL]: hnReply } });
  try {
    const r = await f.engine.testSource({ id: "hn", builtin: true, kind: "builtin" }, "agents");
    assert.equal(r.count, 1);
    assert.deepEqual(r.first, { title: "T", url: "https://t.example/post" });
    await assert.rejects(readdir(f.root), /ENOENT/, "no session folder, no stored source, no search record");
    await f.engine.testSource({ id: "hn", builtin: true, kind: "builtin" }, "agents");
    assert.equal(f.calls.length, 2, "a test is never served from the answer cache");
  } finally {
    await f.cleanup();
  }
  const exec = async () => ({ stdout: "a long private answer ".repeat(20) });
  const g = await fixture({ exec });
  try {
    await withProgram(g, "yc");
    const r = await g.engine.testSource({ id: "bf", builtin: false, kind: "command", name: "BF", private: true, command: ["yc", "{query}"] }, "test");
    assert.equal(r.count, 1);
    assert.match(r.text, /a long private answer/);
    assert.equal(r.first.title.startsWith("a long private answer"), true);
    await assert.rejects(readdir(g.root), /ENOENT/);
  } finally {
    await g.cleanup();
  }
});

test("AC-1.6: the engine's check refuses websearch when the web source is off (what the plugin's hook asks), and allows it when on", async () => {
  const off = await fixture({ disabled: ["web"] });
  try {
    assert.deepEqual(await off.engine.outsideCheck({ sessionID: "ses_x", tool: "websearch", input: { query: "postgres queue library" } }), { ok: false, error: 'The source "web" is turned off in Settings → Research sources' });
    assert.equal((await off.engine.outsideCheck({ sessionID: "ses_x", tool: "webfetch", input: { url: "https://example.com/" } })).ok, true);
  } finally {
    await off.cleanup();
  }
  const on = await fixture();
  try {
    assert.equal((await on.engine.outsideCheck({ sessionID: "ses_x", tool: "websearch", input: { query: "postgres queue library" } })).ok, true);
  } finally {
    await on.cleanup();
  }
});

// ---- review round 1, finding 1: a redirect is an outgoing request too ----

test("research_fetch: every redirect URL passes the outside-query check BEFORE the next request — a redirect to an address with a stored secret in its path is refused, the second request never happens", async () => {
  const seen = [];
  const s = await serve((req, res) => {
    seen.push(req.url);
    if (req.url === "/go") {
      res.writeHead(302, { location: `http://127.0.0.1:${s.port}/docs/${SECRET}/plans` });
      res.end();
    } else {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("reached");
    }
  });
  const f = await fixture({ secrets: [{ key: "K", scope: "shared", value: SECRET }], engineExtra: { hop: testTransport() } });
  try {
    const r = await f.engine.fetch(call({ url: `http://127.0.0.1:${s.port}/go` }));
    assert.deepEqual(r, { ok: false, status: "refused", error: OUTSIDE });
    assert.deepEqual(seen, ["/go"], "the redirect target was never requested");
    await assert.rejects(readdir(f.root), /ENOENT/, "nothing stored");
    // a clean redirect still works, and is checked too
    const t = await f.engine.fetch(call({ url: `http://127.0.0.1:${s.port}/docs/pricing` }));
    assert.equal(t.ok, true, t.error);
  } finally {
    await f.cleanup();
    await s.close();
  }
});

test("research_fetch: each hop of a redirect chain is checked (private path words, e-mails, internal hosts), and an unavailable check refuses the hop", async () => {
  for (const target of ["https://example.com/u/jane.doe%40halvorsen.no/", "https://example.com/search/billing.int.kestrel.lan/plans", "https://example.com/p/%2Fhome%2Fdev%2Fkestrel%2Fnotes"]) {
    const f = await fixture({ routes: { "https://example.com/start": reply(301, { location: target }, ""), "*": reply(200, { "content-type": "text/plain" }, "reached") } });
    try {
      assert.deepEqual(await f.engine.fetch(call({ url: "https://example.com/start" })), { ok: false, status: "refused", error: OUTSIDE }, target);
      assert.deepEqual(f.calls.map((c) => c.url), ["https://example.com/start"], target);
    } finally {
      await f.cleanup();
    }
  }
  // the check becomes unavailable between the first hop and the redirect: the redirect is refused, nothing more is sent
  let n = 0;
  const f = await fixture({
    engineExtra: { outside: { check: async () => (++n <= 2 ? { ok: true } : { ok: false, error: "Couldn't check this query for private material; try again" }) } },
    routes: { "https://example.com/start": reply(302, { location: "https://example.com/next" }, ""), "*": reply(200, { "content-type": "text/plain" }, "reached") },
  });
  try {
    assert.equal((await f.engine.fetch(call({ url: "https://example.com/start" }))).error, "Couldn't check this query for private material; try again");
    assert.equal(f.calls.length, 1);
  } finally {
    await f.cleanup();
  }
});

// ---- review round 1, finding 3: a damaged sources store refuses research instead of reading as the defaults ----

test("a damaged research sources file: research_search is refused with its sentence (no source runs, nothing is requested), and so is websearch through the outside check", async () => {
  const { createResearchSources } = await import("./researchSources.mjs");
  const f = await fixture({ routes: { "*": json({ hits: [] }) } });
  try {
    const file = join(f.base, "research-sources.json");
    await writeFile(file, "{ broken");
    const store = createResearchSources({ file, log: { warn: () => {} } });
    const engine = createResearchEngine({
      bind: async (b) => ({ childSessionID: b.sessionID, architect: false }),
      root: join(f.base, "research2"),
      hop: async (req) => (f.calls.push({ url: req.url }), json({ hits: [] })),
      sourceList: () => store.rows(),
      loadSecretsStrict: async () => [],
      log: { warn: () => {} },
    });
    const refused = await engine.search(call({ source: "hn", query: "agents" }));
    assert.equal(refused.ok, false);
    assert.match(refused.error, /damaged, so research is paused/);
    const web = await engine.outsideCheck({ sessionID: "ses_x", tool: "websearch", input: { query: "postgres queue library" } });
    assert.equal(web.ok, false);
    assert.match(web.error, /damaged, so research is paused/);
    assert.equal(f.calls.length, 0);
    // fixed: the next save (the user's own) keeps the bad file aside and the same engine works again
    assert.deepEqual(await store.save({ sources: DEFAULT_ORDER.map((id) => ({ id, enabled: true })) }), { ok: true });
    assert.equal((await engine.search(call({ source: "hn", query: "agents" }))).ok, true);
  } finally {
    await f.cleanup();
  }
});

// ---- review round 1, finding 4 (spec §10): at most 30 research_search and 40 research_fetch calls per task round / chat turn ----

const PAGE = reply(200, { "content-type": "text/plain" }, "ok");

test("caps: the 30th research_search of a turn is allowed, the 31st is refused with a sentence before anything runs; fetch has its own 40", async () => {
  const turn = { key: "ses_child:msg_user1" };
  const f = await fixture({ turn, routes: { "*": json({ hits: [] }) } });
  try {
    for (let i = 1; i <= 30; i++) assert.equal((await f.engine.search(call({ source: "hn", query: `q${i}` }))).ok, true, `search ${i}`);
    const before = f.calls.length;
    const over = await f.engine.search(call({ source: "hn", query: "q31" }));
    assert.equal(over.ok, false);
    assert.match(over.error, /30 searches/);
    assert.match(over.error, /work with what you have/i);
    assert.equal(f.calls.length, before, "the refused search sent nothing");
    // fetches are counted apart from searches: 40 are still available
    for (let i = 1; i <= 40; i++) assert.equal((await f.engine.fetch(call({ url: `https://example.com/p${i}` }))).ok, true, `fetch ${i}`);
    const overFetch = await f.engine.fetch(call({ url: "https://example.com/p41" }));
    assert.equal(overFetch.ok, false);
    assert.match(overFetch.error, /40 fetches/);
    // and research_read, the library and the other tools are not counted
    const page = await f.engine.fetch(call({ url: "https://example.com/p1" }));
    assert.equal(page.ok, false);
    assert.equal((await f.engine.read(call({ sourceId: "src_0123456789abcdef" }))).error.includes("30 searches"), false);
  } finally {
    await f.cleanup();
  }
});

test("caps: the counters are per turn / round — a new turn key starts fresh, another session's turn is independent, and the old turn stays used", async () => {
  const turn = { key: "ses_child:msg_user1", scope: "round" };
  const f = await fixture({ turn, routes: { "*": json({ hits: [] }) } });
  try {
    for (let i = 1; i <= 30; i++) await f.engine.search(call({ source: "hn", query: `q${i}` }));
    const full = await f.engine.search(call({ source: "hn", query: "again" }));
    assert.match(full.error, /30 searches.*round/);
    turn.key = "ses_child:msg_user2"; // the next round / turn
    assert.equal((await f.engine.search(call({ source: "hn", query: "fresh" }))).ok, true);
    turn.key = "ses_child:msg_user1";
    assert.equal((await f.engine.search(call({ source: "hn", query: "back" }))).ok, false, "a finished turn does not get a second allowance");
    turn.key = "ses_other:msg_user1";
    assert.equal((await f.engine.search(call({ source: "hn", query: "other" }))).ok, true);
  } finally {
    await f.cleanup();
  }
});

test("caps: a call the binding refuses never uses the allowance; a search that ran and failed does", async () => {
  const turn = { key: "t" };
  const f = await fixture({ turn, routes: { "*": reply(500, {}, "no") } });
  try {
    for (let i = 1; i <= 30; i++) assert.equal((await f.engine.search(call({ source: "hn", query: `q${i}` }))).ok, false); // 500s: they ran
    assert.match((await f.engine.search(call({ source: "hn", query: "q31" }))).error, /30 searches/);
  } finally {
    await f.cleanup();
  }
  const g = await fixture({ turn: { key: "t2" }, bound: "Only Manta and its agents can use this tool" });
  try {
    for (let i = 0; i < 35; i++) assert.match((await g.engine.search(call({ source: "hn", query: "q" }))).error, /Only Manta/);
  } finally {
    await g.cleanup();
  }
});

test("caps: a binding that names no turn is not capped (older callers keep working)", async () => {
  const f = await fixture({ routes: { "*": json({ hits: [] }) } });
  try {
    for (let i = 1; i <= 35; i++) assert.equal((await f.engine.search(call({ source: "hn", query: `q${i}` }))).ok, true);
  } finally {
    await f.cleanup();
  }
});

// ---- review round 1, finding 5 (AC-1.10): Test on the web row runs the query through OpenCode's own web-search route ----

const WEB = { id: "web", builtin: true, kind: "builtin" };

test("testSource on the web row: the editable query goes through the outside-query check, then OpenCode's web search; count and first result are reported; nothing is stored", async () => {
  const asked = [];
  const f = await fixture({
    secrets: [{ key: "K", scope: "shared", value: SECRET }],
    engineExtra: { webSearch: async (req) => (asked.push(req), [{ url: "https://example.com/a", title: "A result", content: "text" }, { url: "https://example.com/b" }]) },
  });
  try {
    const r = await f.engine.testSource(WEB, "postgres job queue");
    assert.deepEqual(r, { count: 2, first: { title: "A result", url: "https://example.com/a" } });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].query, "postgres job queue");
    assert.equal(typeof asked[0].directory, "string");
    // the check runs first: a secret in the typed query is refused and OpenCode is never asked
    await assert.rejects(f.engine.testSource(WEB, `postgres ${SECRET}`), (e) => e.message === OUTSIDE);
    assert.equal(asked.length, 1);
    await assert.rejects(readdir(f.root), /ENOENT/, "no session folder, no stored source");
    // a result without a title shows its address
    const g = await fixture({ engineExtra: { webSearch: async () => [{ url: "https://example.com/only" }] } });
    try {
      assert.deepEqual(await g.engine.testSource(WEB, "q"), { count: 1, first: { title: "https://example.com/only", url: "https://example.com/only" } });
    } finally {
      await g.cleanup();
    }
  } finally {
    await f.cleanup();
  }
});

test("testSource on the web row: a test of a source that is turned off still works (the check used is the research_search one); failures are sentences, never a stack", async () => {
  const f = await fixture({ disabled: ["web"], engineExtra: { webSearch: async () => [] } });
  try {
    assert.deepEqual(await f.engine.testSource(WEB, "q"), { count: 0 });
  } finally {
    await f.cleanup();
  }
  for (const [thrown, re] of [[new Error("Web search provider is required"), /no web search provider/i], [new Error("ECONNREFUSED 127.0.0.1:4096 /home/dev/.config"), /Web search failed; try again/], [Object.assign(new Error("timeout"), { name: "TimeoutError" }), /took too long/i]]) {
    const g = await fixture({ engineExtra: { webSearch: async () => { throw thrown; } } });
    try {
      await assert.rejects(g.engine.testSource(WEB, "q"), (e) => e instanceof ResearchError && re.test(e.message) && !/4096|home/.test(e.message));
    } finally {
      await g.cleanup();
    }
  }
  const h = await fixture({ secrets: "throw", engineExtra: { webSearch: async () => [{ url: "https://x" }] } });
  try {
    await assert.rejects(h.engine.testSource(WEB, "q"), (e) => /Couldn't check this query/.test(e.message));
  } finally {
    await h.cleanup();
  }
  const none = await fixture();
  try {
    await assert.rejects(none.engine.testSource(WEB, "q"), (e) => e instanceof ResearchError && /isn't available/.test(e.message));
  } finally {
    await none.cleanup();
  }
});

// ---- review round 2: EVERY outgoing research request is checked, redirect hops included (one chokepoint: the engine's hop) ----

test("built-in adapter redirect: a clean Hacker News search redirected (by the server) to an address with a stored secret in its path never makes the second request", async () => {
  const seen = [];
  const s = await serve((req, res) => {
    seen.push(req.url);
    res.writeHead(302, { location: `https://outside.example/docs/${SECRET}/plans` });
    res.end();
  });
  const real = testTransport();
  const second = [];
  const hop = async (req) => {
    const u = new URL(req.url);
    if (u.hostname === "hn.algolia.com") return real({ ...req, url: `http://127.0.0.1:${s.port}${u.pathname}${u.search}` }); // the loopback server stands in for HN
    second.push(req.url); // anything else is the redirect target: it must never be asked
    return reply(200, { "content-type": "application/json" }, JSON.stringify({ hits: [] }));
  };
  const f = await fixture({ secrets: [{ key: "K", scope: "shared", value: SECRET }], engineExtra: { hop } });
  try {
    const r = await f.engine.search(call({ source: "hn", query: "agents" }));
    assert.deepEqual(r, { ok: false, status: "refused", error: OUTSIDE });
    assert.equal(seen.length, 1, "the search itself was made once");
    assert.deepEqual(second, [], "the redirect target was never requested");
    assert.deepEqual(await f.engine.searchesOf("ses_child"), [], "a refused search is not recorded");
  } finally {
    await f.cleanup();
    await s.close();
  }
});

test("every built-in adapter that follows redirects is covered: hn, arxiv, packages (deps.dev and npm), stackoverflow — each refuses a redirect to a secret path before the next request", async () => {
  const cases = [["hn", "agents"], ["arxiv", "agents"], ["packages", "npm:react"], ["packages", "job queue"], ["stackoverflow", "pg queue"]];
  for (const [source, query] of cases) {
    const f = await fixture({ secrets: [{ key: "K", scope: "shared", value: SECRET }], routes: { "*": (req) => (req.url.includes("outside.example") ? PAGE : reply(302, { location: `https://outside.example/${SECRET}` }, "")) } });
    try {
      const r = await f.engine.search(call({ source, query }));
      assert.deepEqual(r, { ok: false, status: "refused", error: OUTSIDE }, `${source} ${query}`);
      assert.equal(f.calls.filter((c) => c.url.includes("outside.example")).length, 0, `${source} ${query}: the target was requested`);
    } finally {
      await f.cleanup();
    }
  }
});

test("single-hop adapters (GitHub, Brave for Reddit and X) never follow a redirect at all: a 302 is an error and no second request is made", async () => {
  for (const source of ["github", "reddit", "x"]) {
    const f = await fixture({ secrets: [{ key: "K", scope: "shared", value: SECRET }, ...braveSecrets], routes: { "*": (req) => (req.url.includes("outside.example") ? PAGE : reply(302, { location: `https://outside.example/${SECRET}` }, "")) } });
    try {
      const r = await f.engine.search(call({ source, query: "agents" }));
      assert.equal(r.ok, false, source);
      assert.equal(f.calls.filter((c) => c.url.includes("outside.example")).length, 0, source);
    } finally {
      await f.cleanup();
    }
  }
});

const PUBLIC_URL_SOURCE = { id: "pubsrc", name: "Pub", description: "d", url: "https://search.example.com/api?q={query}", private: false };

test("non-private user URL source: a same-origin redirect to a path with a stored secret is refused before the next request; a clean same-origin redirect still works", async () => {
  const f = await fixture({
    secrets: [{ key: "K", scope: "shared", value: SECRET }],
    extras: [PUBLIC_URL_SOURCE],
    routes: {
      "https://search.example.com/api?q=leak": reply(302, { location: `https://search.example.com/docs/${SECRET}/plans` }, ""),
      "https://search.example.com/api?q=clean": reply(302, { location: "https://search.example.com/results/1" }, ""),
      "https://search.example.com/results/1": reply(200, { "content-type": "text/plain" }, "the answer"),
      "*": PAGE,
    },
  });
  try {
    assert.deepEqual(await f.engine.search(call({ source: "pubsrc", query: "leak" })), { ok: false, status: "refused", error: OUTSIDE });
    assert.deepEqual(f.calls.map((c) => c.url), ["https://search.example.com/api?q=leak"], "the redirect target was never requested");
    f.calls.length = 0;
    const ok = await f.engine.search(call({ source: "pubsrc", query: "clean" }));
    assert.equal(ok.ok, true, ok.error);
    assert.match(ok.text, /the answer/);
    assert.equal(f.calls.length, 2);
  } finally {
    await f.cleanup();
  }
});

test("a PRIVATE user URL source may receive private material: its redirects are followed (same origin), even to a path that carries a stored secret, and the query is not checked", async () => {
  const f = await fixture({
    secrets: [{ key: "K", scope: "shared", value: SECRET }],
    extras: [{ ...PUBLIC_URL_SOURCE, id: "privsrc", private: true }],
    routes: {
      [`https://search.example.com/api?q=${SECRET}`]: reply(302, { location: `https://search.example.com/docs/${SECRET}/plans` }, ""),
      [`https://search.example.com/docs/${SECRET}/plans`]: reply(200, { "content-type": "text/plain" }, "private answer"),
      "*": PAGE,
    },
  });
  try {
    const r = await f.engine.search(call({ source: "privsrc", query: SECRET }));
    assert.equal(r.ok, true, r.error);
    assert.match(r.text, /private answer/);
    assert.equal(f.calls.length, 2, "the redirect was followed");
    // a cross-origin redirect is still refused for the existing reason, checked or not
    const g = await fixture({ extras: [{ ...PUBLIC_URL_SOURCE, id: "privsrc", private: true }], routes: { "*": reply(302, { location: "https://elsewhere.example/x" }, "") } });
    try {
      assert.match((await g.engine.search(call({ source: "privsrc", query: "q" }))).error, /another site/);
    } finally {
      await g.cleanup();
    }
  } finally {
    await f.cleanup();
  }
});

test("the check is the DEFAULT of the one chokepoint: when the check can't be made, a built-in adapter's own request is refused too, and Settings → Test (a person's query) is not checked", async () => {
  const f = await fixture({ secrets: "throw", routes: { [HN_URL]: hnReply } });
  try {
    assert.equal((await f.engine.search(call({ source: "hn", query: "agents" }))).ok, false);
    assert.equal(f.calls.length, 0);
    // a person typed this query in Settings: no check, so a test of a built-in still runs
    const t = await f.engine.testSource({ id: "hn", builtin: true, kind: "builtin" }, "agents");
    assert.equal(t.count, 1);
  } finally {
    await f.cleanup();
  }
});

// ---- research upgrade, step 1: honest statuses and four defects (docs/specs/research-upgrade.md) ----

const HN = (q) => `https://hn.algolia.com/api/v1/search?query=${q}&tags=story&hitsPerPage=10`;
const jsonReply = (obj, status = 200) => reply(status, { "content-type": "application/json" }, JSON.stringify(obj));

test("statuses: a search that couldn't be answered says WHY (blocked, rate-limited, timeout, failed, refused); a search that was answered and found nothing is `empty`, a success", async () => {
  const f = await fixture({
    routes: {
      [HN("blocked")]: reply(403, { "content-type": "text/html" }, "<html>Access denied</html>"),
      [HN("limited")]: reply(429, {}, "slow down"),
      [HN("down")]: reply(503, {}, "unavailable"),
      [HN("garbage")]: reply(200, { "content-type": "application/json" }, "<html>"),
      [HN("slow")]: () => {
        throw new ResearchError("The page took too long to answer", "timeout");
      },
      [HN("nothing")]: jsonReply({ hits: [] }),
      [HN("found")]: jsonReply({ hits: [{ title: "T", url: "https://t.example/", points: 1, num_comments: 0, objectID: "1" }] }),
    },
  });
  try {
    const ask = (query, source = "hn") => f.engine.search(call({ source, query }));
    assert.equal((await ask("blocked")).status, "blocked");
    assert.equal((await ask("limited")).status, "rate-limited");
    assert.equal((await ask("down")).status, "failed");
    assert.equal((await ask("garbage")).status, "failed");
    assert.equal((await ask("slow")).status, "timeout");
    const refused = await ask("found", "nope");
    assert.equal(refused.ok, false);
    assert.equal(refused.status, "refused");
    for (const q of ["blocked", "limited", "down", "garbage", "slow"]) assert.equal((await ask(q)).ok, false, q);
    const nothing = await ask("nothing");
    assert.deepEqual([nothing.ok, nothing.status, nothing.results], [true, "empty", []]);
    const found = await ask("found");
    assert.deepEqual([found.ok, found.status], [true, "ok"]);
    // the binding's own refusal is a refusal too
    const unbound = await (await fixture({ bound: "Only the Architect can use this tool" })).engine.search(call({ source: "hn", query: "x" }));
    assert.deepEqual([unbound.ok, unbound.status], [false, "refused"]);
  } finally {
    await f.cleanup();
  }
});

test("statusOfHttp / statusOf / isBlockPage: one mapping — 401/403 blocked, 429 rate-limited, 408/504 timeout, anything else failed; older error codes fold into the vocabulary", async () => {
  const { statusOf, statusOfHttp, isBlockPage } = await import("./research/status.mjs");
  assert.deepEqual([401, 403, 429, 408, 504, 500, 502, 404, 400].map(statusOfHttp), ["blocked", "blocked", "rate-limited", "timeout", "timeout", "failed", "failed", "failed", "failed"]);
  assert.deepEqual(["blocked", "rate-limited", "not-configured", "timeout", "failed", "refused", "too-large", "broken", "bad-input", "unreadable", "whatever", undefined].map((code) => statusOf({ code })), ["blocked", "rate-limited", "not-configured", "timeout", "failed", "refused", "failed", "failed", "refused", "failed", "refused", "refused"]);
  assert.equal(isBlockPage("You've been blocked by network security."), true);
  assert.equal(isBlockPage("A post about network security and how I was blocked from a forum."), false);
});

test("D2: Reddit's block page, answered with HTTP 200 by the Jina reader, is `blocked` and nothing is stored as if it were the post; an X login wall is blocked too", async () => {
  const blockPage = "Title: Blocked\n\nURL Source: https://www.reddit.com/r/ClaudeAI/comments/abc123/nice_agents\n\nWarning: Target URL returned error 403: Forbidden\n\nMarkdown Content:\nYou've been blocked by network security.\n\nTo continue, log in to your Reddit account or use your developer token\n\nIf you think you've been blocked by mistake, file a ticket below and we'll look into it.";
  const f = await fixture({
    routes: {
      "https://r.jina.ai/https://x.com/a/status/1234567890": reply(200, { "content-type": "text/plain" }, blockPage),
      "https://r.jina.ai/https://x.com/b/status/1234567891": reply(200, { "content-type": "text/plain" }, "Title: Log in\n\nMarkdown Content:\nPlease log in to continue."),
      "https://r.jina.ai/https://x.com/c/status/1234567892": reply(200, { "content-type": "text/plain" }, "Title: X\n\nMarkdown Content:\n"),
    },
  });
  try {
    const blocked = await f.engine.fetch(call({ url: "https://x.com/a/status/1234567890" }));
    assert.deepEqual([blocked.ok, blocked.status], [false, "blocked"]);
    assert.equal((await f.engine.fetch(call({ url: "https://x.com/b/status/1234567891" }))).status, "blocked");
    assert.equal((await f.engine.fetch(call({ url: "https://x.com/c/status/1234567892" }))).status, "failed", "an empty shell is a failure, not a wall");
    await assert.rejects(readdir(f.root), /ENOENT/, "no source file was written for any of them");
  } finally {
    await f.cleanup();
  }
});

test("D3: when Brave could not apply the site restriction, or nothing of the platform came back, a reddit/x search is `partial` with a note — never 'no results'", async () => {
  const blog = braveResult("https://blog.example.com/post");
  const f = await fixture({
    secrets: braveSecrets,
    routes: { [BRAVE]: (req) => (new URL(req.url).searchParams.get("q").includes("noted") ? braveReply([blog], { applied: false }) : new URL(req.url).searchParams.get("q").includes("none") ? braveReply([]) : braveReply([blog])) },
  });
  try {
    for (const query of ["noted agents", "silent agents", "none agents"]) {
      for (const [source, host] of [["x", "x.com"], ["reddit", "reddit.com"]]) {
        const r = await f.engine.search(call({ source, query }));
        assert.equal(r.ok, true, r.error);
        assert.equal(r.status, "partial", `${source} ${query}`);
        assert.deepEqual(r.results, []);
        assert.match(r.note, new RegExp(`Brave Search returned nothing from ${host.replace(".", "\\.")}.*coverage is thin`));
        assert.ok(!/websearch/.test(r.note));
      }
    }
    // the provider says it could not apply `site:` even though an in-scope result came back: the result is kept and the gap is said
    const g = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: braveReply([braveResult("https://www.reddit.com/r/x/comments/abc123/a"), blog], { applied: false }) } });
    try {
      const r = await g.engine.search(call({ source: "reddit", query: "agents" }));
      assert.equal(r.status, "partial");
      assert.deepEqual(r.results.map((x) => x.url), ["https://www.reddit.com/r/x/comments/abc123/a"]);
      assert.match(r.note, /couldn't limit this search to reddit\.com.*coverage is thin/);
    } finally {
      await g.cleanup();
    }
  } finally {
    await f.cleanup();
  }
});

// ---- research upgrade, step 2: a "last N days" window ----

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0); // 2026-12-09 12:00 UTC
const secs = (days) => Math.floor((NOW - days * 86_400_000) / 1000);

test("days: Hacker News, GitHub, Stack Overflow and arXiv get the provider's own date filter, and the answer says it was applied by the source", async () => {
  const f = await fixture({
    now: () => NOW,
    routes: {
      [`https://hn.algolia.com/api/v1/search?query=agents&tags=story&hitsPerPage=10&numericFilters=${encodeURIComponent(`created_at_i>${secs(30)}`)}`]: jsonReply({ hits: [{ title: "New", url: "https://n.example/", points: 9, num_comments: 2, objectID: "5", created_at: "2026-12-01T08:00:00.000Z" }] }),
      "*": (req) => {
        const u = new URL(req.url);
        if (u.hostname === "api.github.com") return ghJson({ items: [repoItem()] });
        if (u.hostname === "api.stackexchange.com") return jsonReply({ items: [{ title: "Q", link: "https://so.example/q", score: 1, answer_count: 0, creation_date: secs(3) }], quota_remaining: 200 });
        if (u.hostname === "export.arxiv.org") return reply(200, { "content-type": "application/atom+xml" }, `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2612.00001v1</id><published>2026-12-05T00:00:00Z</published><title>T</title><summary>s</summary></entry></feed>`);
        throw new Error(`unexpected ${req.url}`);
      },
    },
  });
  try {
    const ask = (source, days = 30) => f.engine.search(call({ source, query: "agents", days }));
    const hn = await ask("hn");
    assert.equal(hn.ok, true, hn.error);
    assert.deepEqual(hn.window, { days: 30, applied: "provider" });
    assert.equal(hn.results[0].date, "2026-12-01", "HN results carry a date");
    assert.equal(hn.applied, undefined, "the internal marker is not part of the answer");

    const gh = await ask("github");
    assert.equal(new URL(f.calls.find((c) => c.url.includes("api.github.com")).url).searchParams.get("q"), "agents pushed:>=2006-11-09".replace("2006", "2026"));
    assert.deepEqual(gh.window, { days: 30, applied: "provider" });

    const so = await ask("stackoverflow", 7);
    assert.equal(new URL(f.calls.find((c) => c.url.includes("stackexchange")).url).searchParams.get("fromdate"), String(secs(7)));
    assert.deepEqual(so.window, { days: 7, applied: "provider" });

    const ax = await ask("arxiv", 14);
    const axUrl = new URL(f.calls.find((c) => c.url.includes("arxiv")).url);
    assert.equal(axUrl.searchParams.get("search_query"), "all:agents AND submittedDate:[202611251200 TO 202612091200]");
    assert.equal(axUrl.searchParams.get("sortBy"), "submittedDate");
    assert.deepEqual(ax.window, { days: 14, applied: "provider" });
  } finally {
    await f.cleanup();
  }
});

test("days: a source that cannot apply a window (packages, a user's source) says so instead of pretending; without days no window is mentioned", async () => {
  const f = await fixture({
    now: () => NOW,
    extras: [{ id: "internal", name: "Internal", description: "d", url: "https://search.example.com/api?q={query}", private: true }],
    routes: { "*": jsonReply({ objects: [{ package: { name: "left-pad", version: "1.0.0", date: "2020-01-01T00:00:00Z" }, downloads: { weekly: 5 } }] }) },
  });
  try {
    const pkg = await f.engine.search(call({ source: "packages", query: "left pad", days: 30 }));
    assert.deepEqual(pkg.window, { days: 30, applied: "not-supported" });
    assert.equal(pkg.results.length, 1, "nothing is dropped on a window the source can't apply");
    const mine = await f.engine.search(call({ source: "internal", query: "x", days: 30 }));
    assert.deepEqual(mine.window, { days: 30, applied: "not-supported" });
    const plain = await f.engine.search(call({ source: "packages", query: "left pad" }));
    assert.equal(Object.hasOwn(plain, "window"), false);
  } finally {
    await f.cleanup();
  }
});

test("days: Reddit and X searches pass the window to Brave as a date range (the provider applies it); Reddit says `provider`, X still filters on each post's own date afterwards", async () => {
  const f = await fixture({ now: () => NOW, secrets: braveSecrets, routes: { [BRAVE]: braveReply([braveResult("https://www.reddit.com/r/x/comments/aaa111/fresh", { title: "Fresh", page_age: "2026-12-05T10:00:00" })]) } });
  try {
    const r = await f.engine.search(call({ source: "reddit", query: "agents", days: 30 }));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.results.map((x) => x.title), ["Fresh"]);
    assert.equal(r.results[0].date, "2026-12-05");
    assert.deepEqual(r.window, { days: 30, applied: "provider" });
    assert.equal(r.status, "ok");
    assert.equal(new URL(f.calls[0].url).searchParams.get("freshness"), "2026-11-09to2026-12-09");
    // another window is another range; no window sends none
    await f.engine.search(call({ source: "reddit", query: "agents", days: 1 }));
    assert.equal(new URL(f.calls[1].url).searchParams.get("freshness"), "2026-12-08to2026-12-09");
    const all = await f.engine.search(call({ source: "reddit", query: "agents" }));
    assert.equal(new URL(f.calls[2].url).searchParams.has("freshness"), false);
    assert.equal(Object.hasOwn(all, "window"), false);
    // X: the range goes to Brave as well, and the window is applied again on the post's own date (the reader's answer is the precise one)
    await f.engine.search(call({ source: "x", query: "agents", days: 7 }));
    assert.equal(new URL(f.calls[3].url).searchParams.get("freshness"), "2026-12-02to2026-12-09");
  } finally {
    await f.cleanup();
  }
});

test("days: must be a whole number from 1 to 365 (else refused before any request); it is part of the answer-cache key and of what the binding verifies", async () => {
  const f = await fixture({ now: () => NOW, routes: { "*": jsonReply({ hits: [] }) } });
  try {
    for (const days of [0, 366, 1.5, "7", null, -3]) {
      const r = await f.engine.search(call({ source: "hn", query: "agents", days }));
      assert.deepEqual([r.ok, r.status], [false, "refused"], String(days));
      assert.match(r.error, /days must be a whole number from 1 to 365/);
    }
    assert.equal(f.calls.length, 0);
    await f.engine.search(call({ source: "hn", query: "agents", days: 7 }));
    await f.engine.search(call({ source: "hn", query: "agents", days: 7 }));
    assert.equal(f.calls.length, 1, "the same window is answered from the cache");
    await f.engine.search(call({ source: "hn", query: "agents", days: 30 }));
    await f.engine.search(call({ source: "hn", query: "agents" }));
    assert.equal(f.calls.length, 3, "another window, or none, is another request");
    const sent = f.binds.at(-1).b.raw;
    assert.deepEqual(Object.keys(sent), ["source", "query"], "days is verified only when the model sent it");
    assert.equal(f.binds.find((x) => x.b.raw.days === 7) !== undefined, true);
  } finally {
    await f.cleanup();
  }
});

// ---- research upgrade, step 3: Reddit through Brave Search ----

const REDDIT_POST = "https://www.reddit.com/r/replit/comments/1j5jjod/prompts_that_have_improved_agent_code_quality_and/";
const brave3 = () =>
  braveReply([
    // no engagement line anywhere, only a COMMENT's points (`**u/Tight-Grocery9053** · 3 points`): never the post's numbers
    braveResult("https://www.reddit.com/r/codex/comments/zzz999/how_do_you_prompt/", { title: "How do you prompt? : r/codex", description: "People answer.", extra_snippets: ["**u/Tight-Grocery9053** · 3 points · August 30, 2026 at 4:10 PM UTC"] }),
    braveResult(REDDIT_POST, { title: "Prompts that have improved agent code quality and reduced errors. : r/replit", page_age: "2025-03-07T09:00:00", description: "Posted by **u/aiakos** in r/replit · 23 points · 5 comments · March 7, 2025", extra_snippets: ["The first step is for you to propose a plan and implementation strategy"] }),
    braveResult("https://www.reddit.com/r/x/comments/yyy888/plain/", { title: "Plain", description: "Just words." }),
  ]);

test("reddit search: the subreddit comes from the address; votes and comment counts only when a snippet carries Reddit's own header line (labelled as of the crawl); a comment's points are never the post's", async () => {
  const f = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: brave3() } });
  try {
    const r = await f.engine.search(call({ source: "reddit", query: "best way to write prompts for coding agents" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "ok");
    assert.equal(r.results.length, 3);
    const [noHeader, withHeader, third] = r.results;
    assert.equal(withHeader.url, REDDIT_POST);
    assert.deepEqual(withHeader.engagement, { points: 23, comments: 5 });
    assert.equal(withHeader.engagementAsOf, "crawl");
    assert.equal(withHeader.subreddit, "replit");
    assert.equal(withHeader.date, "2025-03-07");
    assert.equal(noHeader.engagement, undefined, "no numbers are invented");
    assert.equal(noHeader.engagementAsOf, undefined);
    assert.equal(noHeader.subreddit, "codex");
    assert.equal(third.engagement, undefined);
    assert.equal(third.date, undefined, "no page_age, no date");
    for (const x of r.results) assert.equal(x.sourceText, undefined, "the internal text field never reaches the model");
  } finally {
    await f.cleanup();
  }
  assert.deepEqual(parseRedditEngagement("Posted by u/x in r/y · 7 points · 7 comments · Dec 9, 2026"), { points: 7, comments: 7 });
  assert.deepEqual(parseRedditEngagement("Posted by **u/x** in r/y · 1 point · 1 comment · Dec 9, 2026"), { points: 1, comments: 1 });
  assert.deepEqual(parseRedditEngagement("Posted by **u/x** in r/y · 1.2k points · 340 comments · Dec 9, 2026"), { points: 1200, comments: 340 });
  assert.deepEqual(parseRedditEngagement("Posted by **u/x** in r/y · 12 points · Dec 9, 2026"), { points: 12 });
  assert.equal(parseRedditEngagement("**u/x** · 3 points · August 30, 2026 at 4:10 PM UTC"), null);
  assert.equal(parseRedditEngagement(""), null);
});

test("reddit search: each result's text (title, address, description and extra snippets, up to 1,500 characters) is stored as a source of the calling session; a quote from it passes the library's check; another session can't read it, even from the answer cache", async () => {
  const f = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: brave3() } });
  try {
    const r = await f.engine.search(call({ source: "reddit", query: "best way to write prompts for coding agents" }));
    const hit = r.results[1];
    assert.match(hit.sourceId, /^src_[0-9a-f]{16}$/);
    const stored = await f.engine.getSource("ses_child", hit.sourceId);
    assert.equal(stored.url, hit.url);
    assert.equal(stored.finalUrl, hit.url);
    assert.equal(stored.private, false);
    assert.ok(stored.text.split("\n\n").slice(1).join("\n\n").length <= 1500, "the result's text is cut at 1,500 characters");
    assert.match(stored.text, /^Prompts that have improved agent code quality and reduced errors\. : r\/replit\nhttps:\/\/www\.reddit\.com\/r\/replit\/.*\nr\/replit · 2025-03-07 · 23 points, 5 comments \(as of the search engine's crawl\)\n\n/);

    const library = createResearchLibrary({ root: join(f.base, "library"), bind: async (b) => ({ childSessionID: b.sessionID, project: "p", agent: "market" }), getSource: f.engine.getSource, log: { warn() {} } });
    const saved = await library.save({ ...call(), topic: "Prompting coding agents", summary: "Ask for a plan first.", findings: [{ claim: "Plan first, then implement", sourceId: hit.sourceId, quote: "The first step is for you to propose a plan and implementation strategy" }], shelfLifeDays: 30, shelfLifeWhy: "Practice changes monthly.", shelfLifeVerified: false, scope: "global" });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const wrong = await library.save({ ...call(), topic: "Prompting coding agents 2", summary: "x", findings: [{ claim: "A made-up claim", sourceId: hit.sourceId, quote: "this sentence was never in the stored result text at all" }], shelfLifeDays: 30, shelfLifeWhy: "x", shelfLifeVerified: false, scope: "global" });
    assert.equal(wrong.ok, false);

    // a second session asking the same thing is served from the cache but gets its OWN stored sources
    const again = await f.engine.search(call({ sessionID: "ses_other", source: "reddit", query: "best way to write prompts for coding agents" }));
    assert.equal(f.calls.length, 1, "answered from the cache");
    assert.notEqual(again.results[1].sourceId, hit.sourceId);
    assert.ok(await f.engine.getSource("ses_other", again.results[1].sourceId));
    assert.equal(await f.engine.getSource("ses_other", hit.sourceId), null);
  } finally {
    await f.cleanup();
  }
});

test("reddit search: only the first 1,500 characters of a long result are stored, and the header line carries the subreddit, date and engagement", async () => {
  const long = braveResult("https://www.reddit.com/r/x/comments/abc123/long_thread/", { title: "Long thread : r/x", page_age: "2026-12-01T00:00:00", description: "Posted by **u/someone** in r/x · 7 points · 7 comments · December 1, 2026", extra_snippets: [`${"word ".repeat(1000)}END`] });
  const f = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: braveReply([long]) } });
  try {
    const r = await f.engine.search(call({ source: "reddit", query: "long thread" }));
    const stored = await f.engine.getSource("ses_child", r.results[0].sourceId);
    const [head, ...body] = stored.text.split("\n\n");
    assert.match(head, /\nr\/x · 2026-12-01 · 7 points, 7 comments \(as of the search engine's crawl\)$/);
    assert.equal(body.join("\n\n").length, 1500);
    assert.ok(!stored.text.includes("END"));
  } finally {
    await f.cleanup();
  }
});

// ---- research upgrade, step 4: X through Brave Search (to find posts) and the free X post reader (for counts) ----

// a real answer of https://api.fxtwitter.com/jack/status/20, recorded 2026-12-09 (served here under a longer, valid-looking id)
const FX_JACK = readFileSync(new URL("./fixtures/research/fxtwitter-jack-20-2026-12-09.json", import.meta.url), "utf-8");
const fxReply = (over = {}) => reply(200, { "content-type": "application/json" }, JSON.stringify({ ...JSON.parse(FX_JACK), ...over }));
const braveItems = (urls) => braveReply(urls.map((u, i) => braveResult(u, { title: `Post ${i}` })));
const status = (user, id) => `https://x.com/${user}/status/${id}`;

test("x search: each X post Brave found is looked up for likes, reposts, replies, quotes, views and its date (live); a profile address is left as it is", async () => {
  const f = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: braveItems([status("jack", "1234567890"), "https://x.com/jack"]), "https://api.fxtwitter.com/jack/status/1234567890": fxReply() } });
  try {
    const r = await f.engine.search(call({ source: "x", query: "first tweet" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "ok");
    assert.deepEqual(r.results[0].engagement, { likes: 325117, reposts: 126116, replies: 19255, quotes: 8094 });
    assert.equal(r.results[0].engagementAsOf, "live");
    assert.equal(r.results[0].date, "2006-03-21");
    assert.equal(r.results[0].author, "@jack");
    assert.equal(r.results[1].engagement, undefined);
    assert.equal(new URL(f.calls[0].url).hostname, "api.search.brave.com");
    assert.deepEqual(f.calls.slice(1).map((c) => c.url), ["https://api.fxtwitter.com/jack/status/1234567890"]);
    assert.equal(r.results.every((x) => x.text === undefined), true);
  } finally {
    await f.cleanup();
  }
});

test("x search: at most 8 posts are looked up, 4 at a time; the rest are said to be unchecked", async () => {
  let live = 0;
  let peak = 0;
  const lookup = async () => {
    live += 1;
    peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 15));
    live -= 1;
    return fxReply();
  };
  const urls = Array.from({ length: 10 }, (_, i) => status(`user${i}`, `${1000000 + i}`));
  const f = await fixture({ secrets: braveSecrets, routes: { [BRAVE]: braveItems(urls), ...Object.fromEntries(urls.map((u) => [u.replace("https://x.com/", "https://api.fxtwitter.com/"), lookup])) } });
  try {
    const r = await f.engine.search(call({ source: "x", query: "many posts" }));
    assert.equal(f.calls.filter((c) => c.url.startsWith("https://api.fxtwitter.com/")).length, 8);
    assert.ok(peak > 1 && peak <= 4, `peak ${peak}`);
    assert.equal(r.status, "partial");
    assert.match(r.note, /Counts were looked up for the first 8 posts only/);
    assert.equal(r.results.filter((x) => x.engagement).length, 8);
  } finally {
    await f.cleanup();
  }
});

test("x search: a lookup that fails (429, 404, not JSON) leaves the post without numbers and makes the answer `partial` with the reason — never a quiet empty", async () => {
  const f = await fixture({
    secrets: braveSecrets,
    routes: {
      [BRAVE]: braveItems([status("a", "1111111"), status("b", "2222222"), status("c", "3333333")]),
      "https://api.fxtwitter.com/a/status/1111111": reply(429, {}, "slow down"),
      "https://api.fxtwitter.com/b/status/2222222": fxReply(),
      "https://api.fxtwitter.com/c/status/3333333": reply(200, { "content-type": "text/html" }, "<html>"),
    },
  });
  try {
    const r = await f.engine.search(call({ source: "x", query: "some posts" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "partial");
    assert.equal(r.results.length, 3);
    assert.deepEqual(r.results.map((x) => Boolean(x.engagement)), [false, true, false]);
    assert.match(r.note, /Counts and dates are missing for 2 of 3 posts \(the X post reader failed: /);
  } finally {
    await f.cleanup();
  }
});

test("x search with days: the window is applied after the lookups on each post's own date; a post with no date is left out and said so", async () => {
  const NOWX = Date.UTC(2026, 11, 9, 12);
  const created = (iso) => fxReply({ tweet: { ...JSON.parse(FX_JACK).tweet, created_timestamp: Date.parse(iso) / 1000 } });
  const f = await fixture({
    now: () => NOWX,
    secrets: braveSecrets,
    routes: {
      [BRAVE]: braveItems([status("new", "1111111"), status("old", "2222222"), "https://x.com/profile_only"]),
      "https://api.fxtwitter.com/new/status/1111111": created("2026-12-05T10:00:00Z"),
      "https://api.fxtwitter.com/old/status/2222222": created("2026-01-05T10:00:00Z"),
    },
  });
  try {
    const r = await f.engine.search(call({ source: "x", query: "recent posts", days: 30 }));
    assert.deepEqual(r.results.map((x) => x.url), [status("new", "1111111")]);
    assert.deepEqual(r.window, { days: 30, applied: "filtered" });
    assert.equal(r.status, "partial");
    assert.match(r.note, /1 post had no date/);
  } finally {
    await f.cleanup();
  }
});

test("x search: the paid X API is never used — no request to api.x.com, whatever secrets exist; only provider-returned, well-formed status ids reach the post reader", async () => {
  const f = await fixture({
    secrets: [{ key: "X_BEARER_TOKEN", scope: "shared", value: "bearer-token-value-123" }, ...braveSecrets],
    routes: { [BRAVE]: braveItems([status("jack", "1234567890"), "https://x.com/<script>/status/12345", "https://x.com/jack/status/12", "https://x.com/jack/status/1234567890/photo/1?x=1"]), "*": fxReply() },
  });
  try {
    await f.engine.search(call({ source: "x", query: "first tweet" }));
    assert.equal(f.calls.some((c) => new URL(c.url).hostname.endsWith("api.x.com")), false);
    assert.equal(f.calls.some((c) => JSON.stringify(c).includes("bearer-token-value-123")), false);
    // `<script>` isn't a handle, `12` isn't an id: no lookup; the photo address is the same status
    assert.deepEqual(f.calls.filter((c) => c.url.includes("fxtwitter")).map((c) => c.url), ["https://api.fxtwitter.com/jack/status/1234567890", "https://api.fxtwitter.com/jack/status/1234567890"]);
  } finally {
    await f.cleanup();
  }
});

test("research_fetch of an X post reads it through the post reader (text, quoted post, counts) and stores it; Jina is only the fallback; a missing post stays not found", async () => {
  const quoted = fxReply({ tweet: { ...JSON.parse(FX_JACK).tweet, quote: { text: "the quoted words", author: { screen_name: "someone" } } } });
  const f = await fixture({ routes: { "https://api.fxtwitter.com/jack/status/1234567890": quoted, "https://api.fxtwitter.com/down/status/1234567": reply(500, {}, "no"), "https://r.jina.ai/https://x.com/down/status/1234567": reply(200, { "content-type": "text/plain" }, `Title: Down\n\nMarkdown Content:\n${"A post body that is long enough to count as content for the reader check. ".repeat(3)}`), "https://api.fxtwitter.com/gone/status/7654321": reply(404, {}, "not found") } });
  try {
    const r = await f.engine.fetch(call({ url: "https://twitter.com/jack/status/1234567890" }));
    assert.equal(r.ok, true, r.error);
    assert.match(r.text, /^jack @jack · 2006-03-21\nhttps:\/\/x\.com\/jack\/status\/1234567890\n\njust setting up my twttr\n\nQuoted post by @someone: the quoted words\n\n325117 likes, 126116 reposts, 19255 replies, 8094 quotes \(live, from the X post reader\)$/);
    assert.equal(r.title, "jack @jack on X");
    assert.equal(f.calls.length, 1, "Jina was not asked");
    assert.equal((await f.engine.getSource("ses_child", r.sourceId)).finalUrl, "https://x.com/jack/status/1234567890");

    const fallback = await f.engine.fetch(call({ url: "https://x.com/down/status/1234567" }));
    assert.equal(fallback.ok, true, fallback.error);
    assert.match(fallback.text, /A post body that is long enough/);

    const before = f.calls.length;
    const gone = await f.engine.fetch(call({ url: "https://x.com/gone/status/7654321" }));
    assert.deepEqual([gone.ok, gone.status], [false, "failed"]);
    assert.match(gone.error, /wasn't found/);
    assert.equal(f.calls.length, before + 1, "a post that isn't there is not retried through Jina");
  } finally {
    await f.cleanup();
  }
});

// ---- research upgrade, step 5: Polymarket ----

// the real Gamma answer for `bitcoin price` (2 events, 3 markets each kept), recorded 2026-12-09, and a price history in the shape of the Data API's
// `/v2/prices-history` answer (`{ data: [{ timestamp, price, resolution_seconds }], pagination }`, checked live 2026-12-21; the CLOB one answers 410)
const PM_SEARCH = JSON.parse(readFileSync(new URL("./fixtures/research/polymarket-search-2026-12-09.json", import.meta.url), "utf-8"));
const pmSeries = (points) => ({ data: points.map(([timestamp, price]) => ({ timestamp, price, resolution_seconds: 1800 })), pagination: { limit: 10000, offset: 0, has_more: false, next_cursor: null } });
const PM_HISTORY = pmSeries([[1796256038, 0.021], [1796515228, 0.887], [1796601631, 0.792], [1796688017, 0.813], [1796774426, 0.9325], [1796817971, 0.8745]]);
const PM_NOW = 1796818000 * 1000;
const PM_URL = "https://gamma-api.polymarket.com/public-search?q=bitcoin%20price&limit_per_type=10&events_status=active";
const pmToken = (market) => JSON.parse(market.clobTokenIds)[0];
const pmHistoryUrl = (market, interval = "1m") => `https://data-api.polymarket.com/v2/prices-history?token_id=${pmToken(market)}&interval=${interval}`;
const [pmM1, pmM2, pmM3] = PM_SEARCH.events[0].markets;

test("polymarket: markets with outcome prices (as probabilities), 1-day change, volume, liquidity, end date, and a price-history summary for the top 3; every market is its event's busiest three", async () => {
  const f = await fixture({ now: () => PM_NOW, routes: { [PM_URL]: jsonReply(PM_SEARCH), [pmHistoryUrl(pmM1)]: jsonReply(PM_HISTORY), [pmHistoryUrl(pmM2)]: jsonReply(PM_HISTORY), [pmHistoryUrl(pmM3)]: jsonReply(PM_HISTORY) } });
  try {
    const r = await f.engine.search(call({ source: "polymarket", query: "bitcoin price" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "ok");
    assert.equal(r.results.length, 6);
    assert.deepEqual(r.results[0], {
      title: "Will the price of Bitcoin be less than $50,000 on December 9?",
      url: "https://polymarket.com/event/bitcoin-price-on-december-9-2026",
      outcomes: [{ name: "Yes", price: 0.872 }, { name: "No", price: 0.128 }],
      change: { day: 0.033 },
      endDate: "2026-12-09",
      closed: false,
      engagement: { volume24h: 10299.612879, volume: 15210.71368, liquidity: 34155.69453 },
      engagementAsOf: "live",
      history: { from: 0.021, to: 0.8745, min: 0.021, max: 0.9325, days: 30 },
    });
    assert.deepEqual(r.results.slice(3).map((x) => x.title.match(/\$[\d,]+/)[0]), ["$46,000", "$48,000", "$46,000"], "the second event's markets, busiest first (46-48k, 48-50k, under 46k)");
    assert.equal(r.results[3].history, undefined, "history only for the top 3 markets");
    assert.equal(r.results.some((x) => "tokenId" in x), false, "the internal token id is not part of the answer");
    assert.match(r.note, /Prices are probabilities/);
    assert.equal(f.calls.length, 4, "one search and three price histories");
  } finally {
    await f.cleanup();
  }
});

test("polymarket: days is the history span (a one-day span asks for the `1d` window and clips the series); the answer says markets are not filtered by it; a history failure keeps the market and is `partial`", async () => {
  const f = await fixture({ now: () => PM_NOW, routes: { [PM_URL]: jsonReply(PM_SEARCH), [pmHistoryUrl(pmM1, "1d")]: jsonReply(PM_HISTORY), [pmHistoryUrl(pmM2, "1d")]: reply(500, {}, "no"), [pmHistoryUrl(pmM3, "1d")]: jsonReply(pmSeries([])) } });
  try {
    const r = await f.engine.search(call({ source: "polymarket", query: "bitcoin price", days: 1 }));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.results[0].history, { from: 0.9325, to: 0.8745, min: 0.8745, max: 0.9325, days: 1 });
    assert.equal(r.results[1].history, undefined);
    assert.equal(r.results[2].history, undefined, "an empty series is not a failure");
    assert.equal(r.status, "partial");
    assert.match(r.note, /days is the price history span \(default 30\); markets are not filtered by date/);
    assert.match(r.note, /Price history is missing for 1 of 3 markets/);
    assert.deepEqual(r.window, { days: 1, applied: "not-supported" });
  } finally {
    await f.cleanup();
  }
});

// queries "limited" (429), "garbage" (unreadable 200) and "nothing" (valid, no hits) must each get their own status
async function assertLimitedGarbageNothing(ask) {
  assert.equal((await ask("limited")).status, "rate-limited");
  assert.equal((await ask("garbage")).status, "failed");
  const nothing = await ask("nothing");
  assert.deepEqual([nothing.ok, nothing.status, nothing.results], [true, "empty", []]);
}

test("polymarket: a refusal, a limit and an unreadable answer are told apart; nothing matched is `empty`; closed markets and events without a usable slug are skipped", async () => {
  const closed = { events: [{ slug: "old-event", markets: [{ question: "Old?", active: true, closed: true, outcomes: "[]", outcomePrices: "[]" }] }, { slug: "has spaces", markets: [{ question: "Bad slug?", active: true, outcomes: "[]", outcomePrices: "[]" }] }] };
  const f = await fixture({
    routes: {
      "https://gamma-api.polymarket.com/public-search?q=blocked&limit_per_type=10&events_status=active": reply(403, {}, "forbidden"),
      "https://gamma-api.polymarket.com/public-search?q=limited&limit_per_type=10&events_status=active": reply(429, {}, "slow"),
      "https://gamma-api.polymarket.com/public-search?q=garbage&limit_per_type=10&events_status=active": reply(200, { "content-type": "text/html" }, "<html>"),
      "https://gamma-api.polymarket.com/public-search?q=nothing&limit_per_type=10&events_status=active": jsonReply({ events: [] }),
      "https://gamma-api.polymarket.com/public-search?q=closed&limit_per_type=10&events_status=active": jsonReply(closed),
    },
  });
  try {
    const ask = (query) => f.engine.search(call({ source: "polymarket", query }));
    assert.deepEqual([(await ask("blocked")).ok, (await ask("blocked")).status], [false, "blocked"]);
    await assertLimitedGarbageNothing(ask);
    assert.deepEqual((await ask("closed")).results, []);
  } finally {
    await f.cleanup();
  }
});

test("polymarket: an event with many brackets shows its three busiest markets only, so other events still appear; at most 10 markets in all", async () => {
  const market = (i) => ({ question: `Bracket ${i}?`, active: true, closed: false, outcomes: '["Yes","No"]', outcomePrices: '["0.5","0.5"]', volume24hr: i * 10, clobTokenIds: "[]" });
  const events = [
    { slug: "big", markets: [1, 2, 3, 4, 5].map(market) },
    ...Array.from({ length: 5 }, (_, n) => ({ slug: `e${n}`, markets: [market(100 + n), market(200 + n), market(300 + n)] })),
  ];
  const f = await fixture({ routes: { "*": jsonReply({ events }) } });
  try {
    const r = await f.engine.search(call({ source: "polymarket", query: "many brackets" }));
    assert.deepEqual(r.results.slice(0, 3).map((x) => x.title), ["Bracket 5?", "Bracket 4?", "Bracket 3?"]);
    assert.equal(r.results.length, 10);
    assert.equal(r.results[3].url, "https://polymarket.com/event/e0");
  } finally {
    await f.cleanup();
  }
});

// ---- research upgrade, step 6: YouTube search and transcripts ----

// real InnerTube answers recorded 2026-12-09 from this box: a search (5 videos kept), the ANDROID player answer of a captioned video (3 tracks kept),
// its timed-text file, and the bot wall every other video got that day
const yt = (name) => readFileSync(new URL(`./fixtures/research/${name}`, import.meta.url), "utf-8");
const YT_SEARCH = yt("youtube-search-2026-12-09.json");
const YT_PLAYER = JSON.parse(yt("youtube-player-dQw4w9WgXcQ-2026-12-09.json"));
const YT_TIMEDTEXT = yt("youtube-timedtext-dQw4w9WgXcQ-2026-12-09.xml");
const YT_BLOCKED = yt("youtube-player-blocked-2026-12-09.json");

const HOSTED_KEY = { scope: "shared", key: "TRANSCRIPT_API_KEY", value: "fixture-transcript-credential" };
const HOSTED_YOUTUBE = "https://transcriptapi.com/api/v2/youtube";
const ORDINARY_VIDEO = "https://www.youtube.com/watch?v=EZrCg0xJklc";

test("hosted YouTube search uses one authenticated page and identifies its route", async (t) => {
  const search = `${HOSTED_YOUTUBE}/search?q=python+tutorial&type=video`;
  const f = await fixture({ secrets: [HOSTED_KEY], routes: { [search]: jsonReply({ results: [{ videoId: "EZrCg0xJklc", title: "A tutorial", channelTitle: "A channel", publishedTimeText: "2 days ago", lengthText: "12:34", viewCountText: "3.4M views" }], has_more: true }) } });
  t.after(f.cleanup);
  const r = await f.engine.search(call({ source: "youtube", query: "python tutorial" }));
  assert.equal(r.status, "ok");
  assert.equal(r.route, "TranscriptAPI");
  assert.equal(r.results[0].viewsText, "3.4M views");
  assert.equal(r.results[0].channel, "A channel");
  assert.equal(r.results[0].duration, "12:34");
  assert.ok(r.results[0].date);
  assert.deepEqual(f.calls.map((c) => c.url), [search]);
  assert.equal(f.calls[0].headers.Authorization, `Bearer ${HOSTED_KEY.value}`);
});

test("hosted YouTube transcript is stored with timestamps, and no captions is an authoritative empty result", async (t) => {
  const endpoint = `${HOSTED_YOUTUBE}/transcript?video_url=EZrCg0xJklc&send_metadata=true`;
  let answer = jsonReply({ video_id: "EZrCg0xJklc", transcript: [{ start: 32.5, text: "A caption" }], language: "en" });
  const f = await fixture({ secrets: [HOSTED_KEY], routes: { [endpoint]: () => answer } });
  t.after(f.cleanup);
  const get = () => f.engine.fetch(call({ url: ORDINARY_VIDEO }));
  const found = await get();
  assert.equal(found.route, "TranscriptAPI");
  assert.match((await f.engine.read(call({ sourceId: found.sourceId }))).text, /\[0:32\] A caption/);
  answer = jsonReply({ code: "no_captions" }, 404);
  const empty = await get();
  assert.equal(empty.status, "empty");
  assert.equal(empty.sourceId, undefined);
  assert.deepEqual(f.calls.map((c) => c.url), [endpoint, endpoint]);
});

const VIDEO_KEY = { scope: "shared", key: "GOOGLE_AI_STUDIO_API_KEY", value: "fixture-video-credential" };
const GEMINI = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent";
const GEMINI_LITE = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";
const geminiDescription = jsonReply({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "A blue slide." }] } }] });

for (const [label, failure] of [["503", jsonReply({}, 503)], ["explicit overload", jsonReply({ error: { message: "High demand" } }, 500)]]) {
  test(`Gemini video falls back on ${label} and stores the description under the answering model`, async (t) => {
    const f = await fixture({ secrets: [VIDEO_KEY], routes: { [GEMINI]: failure, [GEMINI_LITE]: geminiDescription } });
    t.after(f.cleanup);
    const r = await f.engine.fetch(call({ url: ORDINARY_VIDEO, question: "What is shown?" }));
    assert.deepEqual(f.calls.map((c) => c.url), [GEMINI, GEMINI_LITE]);
    assert.equal(f.calls[1].body, f.calls[0].body);
    assert.equal(r.status, "ok", r.error);
    const stored = await f.engine.read(call({ sourceId: r.sourceId }));
    assert.match(stored.text, /Gemini \(gemini-3\.5-flash-lite\).*model's description/);
    assert.match(stored.text, /A blue slide\./);
  });
}

test("Gemini video accepts a 34-second primary response and gives fallback only the remaining 90-second budget", async (t) => {
  let now = Date.UTC(2026, 11, 9);
  let primaryLatency = 34_000;
  const f = await fixture({ now: () => now, secrets: [VIDEO_KEY], routes: {
    [GEMINI]: ({ deadlineAt }) => {
      now += primaryLatency;
      if (now < deadlineAt) return geminiDescription;
      now = deadlineAt;
      throw new ResearchError("The page took too long to answer", "timeout");
    },
    [GEMINI_LITE]: ({ deadlineAt }) => {
      assert.equal(deadlineAt, secondStart + 90_000);
      assert.ok(deadlineAt - now >= 8_000, "leave time for Flash-Lite to answer");
      return geminiDescription;
    },
  } });
  t.after(f.cleanup);
  const input = call({ url: ORDINARY_VIDEO, question: "What is shown?" });
  const slow = await f.engine.fetch(input);
  assert.equal(slow.status, "ok", slow.error);
  assert.match(slow.text, /Gemini \(gemini-3\.5-flash\)/);
  assert.deepEqual(f.calls.map((c) => c.url), [GEMINI]);

  const secondStart = now;
  primaryLatency = Infinity;
  const recovered = await f.engine.fetch(input);
  assert.equal(recovered.status, "ok", recovered.error);
  assert.match(recovered.text, /Gemini \(gemini-3\.5-flash-lite\).*\n.*timed out/);
  assert.deepEqual(f.calls.map((c) => c.url), [GEMINI, GEMINI, GEMINI_LITE]);
});

test("YouTube video questions send only a canonical clip and store a labelled model description", async (t) => {
  const f = await fixture({ secrets: [VIDEO_KEY], routes: { [GEMINI]: jsonReply({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "A blue slide." }] } }], usageMetadata: { promptTokenCount: 123, totalTokenCount: 130 } }) } });
  t.after(f.cleanup);
  const url = "https://youtu.be/EZrCg0xJklc?t=32";
  const question = "What is on screen?";
  const r = await f.engine.fetch(call({ url, question, startSeconds: 30, endSeconds: 45 }));
  assert.equal(r.status, "ok");
  assert.deepEqual(f.binds[0].b.raw, { url, question, startSeconds: 30, endSeconds: 45 });
  assert.equal(f.calls[0].headers["x-goog-api-key"], VIDEO_KEY.value);
  assert.deepEqual(JSON.parse(f.calls[0].body).contents[0].parts, [
    { file_data: { file_uri: ORDINARY_VIDEO }, video_metadata: { start_offset: "30s", end_offset: "45s" } },
    { text: question },
  ]);
  // thinking counts against the output cap on Gemini 3.x; a 1,024 cap cut live answers short
  assert.deepEqual(JSON.parse(f.calls[0].body).generation_config, { max_output_tokens: 4096, thinking_config: { thinking_level: "low" } });
  const stored = await f.engine.read(call({ sourceId: r.sourceId }));
  assert.match(stored.text, /model's description.*not the creator's words/i);
  assert.ok(stored.text.includes(ORDINARY_VIDEO));
  assert.match(stored.text, /0:30–0:45/);
  assert.match(stored.text, /A blue slide\./);
});

test("YouTube question, URL and hosted search privacy refusals make no external requests", async (t) => {
  const f = await fixture({ secrets: [VIDEO_KEY, HOSTED_KEY] });
  t.after(f.cleanup);
  const privateText = "/home/example/private-work/report.txt";
  for (const r of [
    await f.engine.fetch(call({ url: ORDINARY_VIDEO, question: `Read ${privateText}` })),
    await f.engine.fetch(call({ url: `${ORDINARY_VIDEO}&note=${encodeURIComponent(privateText)}`, question: "What is shown?" })),
    await f.engine.search(call({ source: "youtube", query: `Find ${privateText}` })),
  ]) assert.equal(r.status, "refused");
  assert.deepEqual(f.calls, []);
});

test("TranscriptAPI credit exhaustion falls back without hiding why; two unsuccessful routes do not return empty", async (t) => {
  const f = await fixture({ secrets: [HOSTED_KEY], routes: {
    [`${HOSTED_YOUTUBE}/search?q=python+tutorial&type=video`]: jsonReply({}, 402),
    [`${HOSTED_YOUTUBE}/transcript?video_url=EZrCg0xJklc&send_metadata=true`]: jsonReply({}, 402),
    [INNERTUBE.searchUrl]: reply(200, {}, YT_SEARCH),
    [INNERTUBE.playerUrl]: reply(200, {}, YT_BLOCKED),
  } });
  t.after(f.cleanup);
  const search = await f.engine.search(call({ source: "youtube", query: "python tutorial" }));
  assert.equal(search.status, "ok");
  assert.equal(search.route, "YouTube direct");
  assert.match(search.note, /TranscriptAPI rate-limited.*no credits/);
  const transcript = await f.engine.fetch(call({ url: ORDINARY_VIDEO }));
  assert.equal(transcript.status, "rate-limited");
  assert.match(transcript.error, /no credits.*YouTube direct blocked/);
});

test("video questions distinguish missing credentials, refused clips, rate limits and partial output", async (t) => {
  const missing = await fixture({ secrets: [{ ...VIDEO_KEY, scope: "session" }] });
  t.after(missing.cleanup);
  const input = call({ url: ORDINARY_VIDEO, question: "What is shown?" });
  assert.equal((await missing.engine.fetch(input)).status, "not-configured");
  assert.equal((await missing.engine.fetch({ ...input, endSeconds: 61 })).status, "refused");
  assert.equal((await missing.engine.fetch({ ...input, url: "https://example.com/" })).status, "refused");
  assert.deepEqual(missing.calls, []);

  const replies = [jsonReply({}, 429), jsonReply({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "A diagram." }] } }] })];
  const f = await fixture({ secrets: [VIDEO_KEY], routes: { [GEMINI]: () => replies.shift() } });
  t.after(f.cleanup);
  assert.equal((await f.engine.fetch(input)).status, "rate-limited");
  assert.deepEqual(f.calls.map((c) => c.url), [GEMINI]);
  const partial = await f.engine.fetch(input);
  assert.equal(partial.status, "partial");
  assert.match(partial.note, /incomplete/);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(JSON.parse(f.calls[1].body).contents[0].parts[0].video_metadata, { start_offset: "0s", end_offset: "60s" });
});
const YT_NOW = Date.UTC(2026, 11, 9, 13, 0, 0);
const YT_CAPTIONS = YT_PLAYER.captions.playerCaptionsTracklistRenderer.captionTracks;
const ytJson = (text) => reply(200, { "content-type": "application/json" }, text);
const ytRoutes = (over = {}) => ({ [INNERTUBE.searchUrl]: ytJson(YT_SEARCH), [INNERTUBE.playerUrl]: ytJson(JSON.stringify(YT_PLAYER)), [YT_CAPTIONS[0].baseUrl]: reply(200, { "content-type": "text/xml" }, YT_TIMEDTEXT), ...over });

test("youtube search: title, channel, views, duration and the relative date as an approximate one; only the checked query goes out, from the WEB client; non-video shelves are skipped", async () => {
  const f = await fixture({ now: () => YT_NOW, routes: ytRoutes() });
  try {
    const r = await f.engine.search(call({ source: "youtube", query: "coding agent prompts" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "ok");
    assert.equal(r.results.length, 5);
    assert.deepEqual(r.results[0], { title: "How to Use AI Coding Agents Effectively: 6 Prompts to Copy", url: "https://www.youtube.com/watch?v=J6bordGHpPc", channel: "Hot Weights", duration: "9:03", publishedText: "1 day ago", date: "2026-12-08", engagement: { views: 14 }, engagementAsOf: "live" });
    assert.equal(r.results[2].engagement.views, 36111);
    assert.equal(r.results[3].duration, "1:22:31");
    assert.equal(r.results[4].date, "2026-12-09", "13 hours ago");
    assert.match(r.note, /Dates are approximate/);
    const [call0] = f.calls;
    assert.deepEqual([call0.url, call0.method], [INNERTUBE.searchUrl, "POST"]);
    assert.deepEqual(JSON.parse(call0.body), { context: { client: INNERTUBE.web }, query: "coding agent prompts" }, "the body is the client constant and the checked query, nothing else");
  } finally {
    await f.cleanup();
  }
});

test("youtube search with days: YouTube's own upload-date filter nearest to the window; a window between its buckets is cut here on the approximate date, and says so", async () => {
  const f = await fixture({ now: () => YT_NOW, routes: ytRoutes() });
  try {
    const sent = () => JSON.parse(f.calls.at(-1).body).params;
    const week = await f.engine.search(call({ source: "youtube", query: "q1", days: 7 }));
    assert.equal(sent(), "EgIIAw==");
    assert.deepEqual(week.window, { days: 7, applied: "provider" });
    assert.equal(week.results.length, 5);
    const day = await f.engine.search(call({ source: "youtube", query: "q2", days: 1 }));
    assert.equal(sent(), "EgIIAg==");
    assert.equal(day.window.applied, "provider");
    const three = await f.engine.search(call({ source: "youtube", query: "q3", days: 3 }));
    assert.equal(sent(), "EgIIAw==", "the week bucket, then cut to 3 days here");
    assert.deepEqual(three.window, { days: 3, applied: "filtered" });
    assert.deepEqual(three.results.map((x) => x.date), ["2026-12-08", "2026-12-07", "2026-12-07", "2026-12-09"].filter((d) => d >= "2026-12-06"));
    assert.equal(three.results.some((x) => x.publishedText === "5 days ago"), false);
    const month = await f.engine.search(call({ source: "youtube", query: "q4", days: 20 }));
    assert.equal(sent(), "EgIIBA==");
    assert.equal(month.window.applied, "filtered");
    const year = await f.engine.search(call({ source: "youtube", query: "q5", days: 365 }));
    assert.equal(sent(), "EgIIBQ==");
    assert.equal(year.window.applied, "provider");
  } finally {
    await f.cleanup();
  }
});

test("youtube search: a refusal, a limit, an unreadable answer and no hits are told apart", async () => {
  const f = await fixture({ routes: { "*": (req) => ({ blocked: reply(403, {}, "no"), limited: reply(429, {}, "slow"), garbage: ytJson("{}"), nothing: ytJson(JSON.stringify({ contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [{ itemSectionRenderer: { contents: [] } }] } } } } })) })[JSON.parse(req.body).query] } });
  try {
    const ask = (query) => f.engine.search(call({ source: "youtube", query }));
    assert.equal((await ask("blocked")).status, "blocked");
    await assertLimitedGarbageNothing(ask);
  } finally {
    await f.cleanup();
  }
});

test("youtube transcript: research_fetch of a watch, youtu.be or shorts address reads the manual English track through the ANDROID client, stores it with a [mm:ss] marker at least every 30 s, and a quote from it passes the library's check", async () => {
  const f = await fixture({ routes: ytRoutes() });
  try {
    const r = await f.engine.fetch(call({ url: "https://youtu.be/dQw4w9WgXcQ?si=abc" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.title, "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)");
    const player = f.calls[0];
    assert.deepEqual(JSON.parse(player.body), { context: { client: INNERTUBE.android }, videoId: "dQw4w9WgXcQ" });
    assert.equal(player.headers["User-Agent"], INNERTUBE.androidUserAgent);
    assert.equal(f.calls[1].url, YT_CAPTIONS[0].baseUrl, "the manual English track, address untouched (it is signed)");
    const [head, body] = r.text.split("\n\n");
    assert.equal(head, "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)\nhttps://www.youtube.com/watch?v=dQw4w9WgXcQ\nChannel: Rick Astley\nTranscript language: English");
    const lines = body.split("\n");
    assert.match(lines[0], /^\[0:01\] \[♪♪♪\] ♪ We're no strangers to love ♪ ♪ You know the rules and so do I ♪/);
    assert.match(lines[1], /^\[0:35\] ♪ I just wanna tell you how I'm feeling ♪/, "a new marker after 30 seconds");
    for (let i = 1; i < lines.length; i++) assert.ok(Number(/^\[(\d+):(\d\d)\]/.exec(lines[i])[1]) * 60 + Number(/^\[(\d+):(\d\d)\]/.exec(lines[i])[2]) - Number(/^\[(\d+):(\d\d)\]/.exec(lines[i - 1])[1]) * 60 - Number(/^\[(\d+):(\d\d)\]/.exec(lines[i - 1])[2]) >= 30);
    const stored = await f.engine.getSource("ses_child", r.sourceId);
    assert.equal(stored.finalUrl, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");

    const library = createResearchLibrary({ root: join(f.base, "library"), bind: async (b) => ({ childSessionID: b.sessionID, project: "p", agent: "market" }), getSource: f.engine.getSource, log: { warn() {} } });
    const saved = await library.save({ ...call(), topic: "Never gonna", summary: "A song.", findings: [{ claim: "The refrain", sourceId: r.sourceId, quote: "Never gonna give you up" }], shelfLifeDays: 30, shelfLifeWhy: "Songs don't change.", shelfLifeVerified: false, scope: "global" });
    assert.equal(saved.ok, true, JSON.stringify(saved));

    for (const url of ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s", "https://m.youtube.com/shorts/dQw4w9WgXcQ"]) assert.equal((await f.engine.fetch(call({ url }))).ok, true, url);
  } finally {
    await f.cleanup();
  }
});

test("youtube transcript: the bot wall is `blocked` and stores nothing; a video with no captions is `empty`; an empty caption file is `blocked`; a caption address that isn't YouTube's is never requested; a video that can't be played fails", async () => {
  const noCaptions = JSON.stringify({ playabilityStatus: { status: "OK" }, videoDetails: { title: "Silent film", author: "Someone" } });
  const evil = JSON.stringify({ ...YT_PLAYER, captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: "https://evil.example.com/api/timedtext?v=x", languageCode: "en", name: { runs: [{ text: "English" }] } }] } } });
  const private_ = JSON.stringify({ playabilityStatus: { status: "UNPLAYABLE", reason: "Private video" } });
  const byVideo = { loginonlyxx: JSON.stringify({ playabilityStatus: { status: "LOGIN_REQUIRED" } }), blockedxxxx: YT_BLOCKED, nocaptions1: noCaptions, evilcapxxxx: evil, privatexxxx: private_, emptyfilexx: JSON.stringify(YT_PLAYER) };
  const f = await fixture({ routes: { [INNERTUBE.playerUrl]: (req) => ytJson(byVideo[JSON.parse(req.body).videoId]), [YT_CAPTIONS[0].baseUrl]: reply(200, { "content-type": "text/xml" }, "") } });
  try {
    const get = (id) => f.engine.fetch(call({ url: `https://www.youtube.com/watch?v=${id}` }));
    const blocked = await get("blockedxxxx");
    assert.deepEqual([blocked.ok, blocked.status], [false, "blocked"]);
    assert.match(blocked.error, /sign in to confirm it isn't a bot/);
    assert.equal((await get("loginonlyxx")).status, "blocked", "LOGIN_REQUIRED alone is the wall too");
    const none = await get("nocaptions1");
    assert.deepEqual([none.ok, none.status, none.title], [true, "empty", "Silent film"]);
    assert.match(none.note, /no captions/);
    assert.equal(none.sourceId, undefined);
    const emptyFile = await get("emptyfilexx");
    assert.deepEqual([emptyFile.ok, emptyFile.status], [false, "blocked"]);
    assert.match(emptyFile.error, /empty caption file/);
    const bad = await get("evilcapxxxx");
    assert.deepEqual([bad.ok, bad.status], [false, "failed"]);
    assert.equal(f.calls.some((c) => c.url.includes("evil.example.com")), false);
    const gone = await get("privatexxxx");
    assert.deepEqual([gone.ok, gone.status], [false, "failed"]);
    assert.match(gone.error, /can't be played \(Private video\)/);
    await assert.rejects(readdir(f.root), /ENOENT/, "nothing was stored for any of them");
  } finally {
    await f.cleanup();
  }
});

test("youtube: a source switched off in Settings refuses its transcripts too; the throttles are box-wide (10 searches and 20 player calls a minute) and a long queue is refused", async () => {
  const off = await fixture({ disabled: ["youtube"], routes: ytRoutes() });
  try {
    const r = await off.engine.fetch(call({ url: "https://youtu.be/dQw4w9WgXcQ" }));
    assert.deepEqual([r.ok, r.status], [false, "refused"]);
    assert.match(r.error, /"youtube" is turned off/);
    assert.equal(off.calls.length, 0);
  } finally {
    await off.cleanup();
  }
  const made = [];
  const makeThrottle = (opts) => (fn) => {
    const t = (...args) => fn(...args);
    t.queueSize = 0;
    made.push({ opts, t });
    return t;
  };
  const f = await fixture({ engineExtra: { makeThrottle }, routes: ytRoutes() });
  try {
    const byOpts = Object.fromEntries(made.map((m) => [`${m.opts.limit}/${m.opts.interval}`, m]));
    assert.ok(byOpts["10/60000"] && byOpts["20/60000"]);
    byOpts["10/60000"].t.queueSize = 5;
    byOpts["20/60000"].t.queueSize = 5;
    const search = await f.engine.search(call({ source: "youtube", query: "q" }));
    assert.deepEqual([search.ok, search.status], [false, "rate-limited"]);
    const fetched = await f.engine.fetch(call({ url: "https://youtu.be/dQw4w9WgXcQ" }));
    assert.deepEqual([fetched.ok, fetched.status], [false, "rate-limited"]);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.cleanup();
  }
});

test("youtube helpers: addresses, relative dates, the transcript parser and marker format, track choice", () => {
  assert.equal(youtubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x"), "dQw4w9WgXcQ");
  assert.equal(youtubeVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(youtubeVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  for (const bad of ["https://www.youtube.com/watch?v=short", "https://www.youtube.com/channel/UC1234567890", "https://evil.example.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/watch", "ftp://youtu.be/dQw4w9WgXcQ", "nope"]) assert.equal(youtubeVideoId(bad), null, bad);
  const t = Date.UTC(2026, 11, 9, 12);
  assert.equal(relativeInstant("3 days ago", t), t - 3 * 86_400_000);
  assert.equal(relativeInstant("Streamed 2 weeks ago", t), t - 14 * 86_400_000);
  assert.equal(relativeInstant("13 hours ago", t), t - 13 * 3_600_000);
  assert.equal(relativeInstant("Premiering soon", t), null);
  const cues = parseTranscript(`<timedtext format="3"><body><p t="0" d="1000"><s>Tom &amp; Jerry</s> <s t="200">&#39;ok&#39;</s></p><p t="1000" d="10">  </p><p t="3725000" d="10">late</p></body></timedtext>`);
  assert.deepEqual(cues, [{ at: 0, text: "Tom & Jerry 'ok'" }, { at: 3_725_000, text: "late" }]);
  assert.equal(formatTranscript(cues), "[0:00] Tom & Jerry 'ok'\n[1:02:05] late");
  assert.equal(formatTranscript([{ at: 0, text: "a" }, { at: 29_999, text: "b" }, { at: 30_000, text: "c" }]), "[0:00] a b\n[0:30] c");
  const en = { languageCode: "en", name: { simpleText: "English" } };
  const asr = { languageCode: "en", kind: "asr", name: { runs: [{ text: "English (auto-generated)" }] } };
  const de = { languageCode: "de-DE", name: { simpleText: "German" } };
  assert.deepEqual([pickTrack([de, asr, en]).track, pickTrack([de, asr, en]).language], [en, "English"]);
  assert.deepEqual([pickTrack([de, asr]).track, pickTrack([de, asr]).language], [asr, "English (auto-generated)"]);
  assert.deepEqual([pickTrack([de]).track, pickTrack([de]).language], [de, "German"]);
  assert.equal(pickTrack([]), null);
  assert.equal(captionUrl("https://www.youtube.com/api/timedtext?v=x&sig=a,b&fmt=srv3"), "https://www.youtube.com/api/timedtext?v=x&sig=a,b&fmt=srv3");
  assert.equal(captionUrl("https://www.youtube.com/api/timedtext?v=x&sig=a,b"), "https://www.youtube.com/api/timedtext?v=x&sig=a,b&fmt=srv3");
  for (const bad of ["https://evil.example.com/api/timedtext?v=x", "http://www.youtube.com/api/timedtext?v=x", "https://www.youtube.com/other?v=x", "garbage"]) assert.equal(captionUrl(bad), null, bad);
});

// ---- research upgrade, step 7: Bluesky ----

// a real answer of searchPosts for `coding agents` (sort=top, 3 posts kept), recorded 2026-12-09
const BSKY = yt("bluesky-search-2026-12-09.json");
const BSKY_URL = (q, since = "") => `https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent(q)}&sort=top&limit=10${since}`;

test("bluesky: the most engaged posts, with likes, reposts, replies and quotes (live), the date and the address of the post on bsky.app; only the query goes out", async () => {
  const f = await fixture({ routes: { [BSKY_URL("coding agents")]: ytJson(BSKY) } });
  try {
    const r = await f.engine.search(call({ source: "bluesky", query: "coding agents" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "ok");
    assert.equal(r.results.length, 3);
    assert.deepEqual(r.results[1], {
      title: "@davidcrespo.bsky.social",
      url: "https://bsky.app/profile/davidcrespo.bsky.social/post/3n46236flxs2o",
      author: "@davidcrespo.bsky.social",
      date: "2026-12-08",
      engagement: { likes: 41, reposts: 2, replies: 6, quotes: 0 },
      engagementAsOf: "live",
      snippet: JSON.parse(BSKY).posts[1].record.text.replace(/\s+/g, " ").trim().slice(0, 300),
    });
    assert.equal(r.window, undefined);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].method, "GET");
  } finally {
    await f.cleanup();
  }
});

test("bluesky with days: the window is the provider's own `since`; a post without a usable handle or id is skipped; 403 is blocked, 429 rate-limited, junk failed, no hits empty", async () => {
  const NOWB = Date.UTC(2026, 11, 9, 12);
  const sinceOf = (days) => `&since=${encodeURIComponent(new Date(NOWB - days * 86_400_000).toISOString())}`;
  const odd = { posts: [{ uri: "at://did:plc:x/app.bsky.feed.post/3n46236flxs2o", author: { handle: "not a handle" }, record: { text: "x" } }, { uri: "at://did:plc:x/app.bsky.feed.post/3n46236flxs2o", author: { handle: "ok.example.com" }, record: { text: "kept", createdAt: "2026-12-01T00:00:00.000Z" } }, { uri: "at://did:plc:x/app.bsky.feed.post/..", author: { handle: "bad.example.com" }, record: { text: "y" } }] };
  const f = await fixture({
    now: () => NOWB,
    routes: {
      [BSKY_URL("windowed", sinceOf(14))]: ytJson(JSON.stringify(odd)),
      [BSKY_URL("blocked")]: reply(403, {}, "Forbidden"),
      [BSKY_URL("limited")]: reply(429, {}, "slow"),
      [BSKY_URL("junk")]: ytJson("{}"),
      [BSKY_URL("nothing")]: ytJson(JSON.stringify({ posts: [] })),
    },
  });
  try {
    const w = await f.engine.search(call({ source: "bluesky", query: "windowed", days: 14 }));
    assert.equal(w.ok, true, w.error);
    assert.deepEqual(w.window, { days: 14, applied: "provider" });
    assert.deepEqual(w.results.map((x) => x.author), ["@ok.example.com"]);
    assert.equal(w.results[0].engagement && Object.keys(w.results[0].engagement).length, 0, "no counts means no numbers, not zeros");
    const ask = (query) => f.engine.search(call({ source: "bluesky", query }));
    assert.equal((await ask("blocked")).status, "blocked");
    assert.equal((await ask("limited")).status, "rate-limited");
    assert.equal((await ask("junk")).status, "failed");
    const nothing = await ask("nothing");
    assert.deepEqual([nothing.ok, nothing.status, nothing.results], [true, "empty", []]);
  } finally {
    await f.cleanup();
  }
});

test("statuses end to end: a generic fetch, a Reddit/X search (Brave) and a user URL source map an upstream HTTP error with the ONE shared map (403 blocked, 429 rate-limited, 504 timeout, 500 failed); a success says `ok`; Manta's own refusal stays `refused`", async () => {
  const PAGE = (n) => `https://pages.example/${n}`;
  let braveStatus = 200;
  const f = await fixture({
    secrets: braveSecrets,
    extras: [urlSource()],
    routes: {
      [PAGE("ok")]: reply(200, { "content-type": "text/plain" }, "hello"),
      [PAGE("403")]: reply(403, {}, "no"),
      [PAGE("429")]: reply(429, {}, "slow"),
      [PAGE("504")]: reply(504, {}, "late"),
      [PAGE("500")]: reply(500, {}, "oops"),
      [BRAVE]: () => (braveStatus === 200 ? braveReply([braveResult("https://www.reddit.com/r/x/comments/abc123/t")]) : reply(braveStatus, { "content-type": "application/json" }, "upstream said no")),
      "https://search.example.com/api?q=blocked&limit=5": reply(403, {}, "no"),
      "https://search.example.com/api?q=limited&limit=5": reply(429, {}, "slow"),
      "https://search.example.com/api?q=down&limit=5": reply(500, {}, "oops"),
    },
  });
  try {
    const fetched = (n) => f.engine.fetch(call({ url: PAGE(n) }));
    const ok = await fetched("ok");
    assert.deepEqual([ok.ok, ok.status], [true, "ok"]);
    for (const [n, status] of [["403", "blocked"], ["429", "rate-limited"], ["504", "timeout"], ["500", "failed"]]) {
      const r = await fetched(n);
      assert.deepEqual([r.ok, r.status], [false, status], `fetch ${n}`);
    }
    const bad = await f.engine.fetch(call({ url: "ftp://pages.example/x" }));
    assert.deepEqual([bad.ok, bad.status], [false, "refused"]);

    const brave = async () => f.engine.search(call({ source: "reddit", query: "rules" }));
    assert.deepEqual((({ ok, status }) => [ok, status])(await brave()), [true, "ok"]);
    for (const [code, status] of [[403, "blocked"], [429, "rate-limited"], [504, "timeout"], [500, "failed"]]) {
      braveStatus = code;
      const r = await f.engine.search(call({ source: "reddit", query: `rules ${code}` }));
      assert.deepEqual([r.ok, r.status], [false, status], `Brave ${code}`);
    }

    for (const [q, status] of [["blocked", "blocked"], ["limited", "rate-limited"], ["down", "failed"]]) {
      const r = await f.engine.search(call({ source: "internal", query: q }));
      assert.deepEqual([r.ok, r.status], [false, status], `user source ${q}`);
    }
  } finally {
    await f.cleanup();
  }
});

test("unreadable answers are `failed`, never `empty`: HTTP 200 `{}` for HN, GitHub and the npm search, HTML for arXiv (a block page is `blocked`); only a valid answer with no match is `empty`", async () => {
  const GH = "https://api.github.com/search/repositories?q=nothing&per_page=10";
  const NPM = (q) => `https://registry.npmjs.org/-/v1/search?text=${q}&size=8`;
  const ARX = (q) => `https://export.arxiv.org/api/query?search_query=all:${q}&start=0&max_results=8&sortBy=relevance`;
  const xml = (body) => reply(200, { "content-type": "application/atom+xml" }, body);
  const f = await fixture({
    routes: {
      [HN("junk")]: jsonReply({}),
      [HN("none")]: jsonReply({ hits: [] }),
      "https://api.github.com/search/repositories?q=junk&per_page=10": ghJson({}),
      [GH]: ghJson({ items: [] }),
      [NPM("junk")]: jsonReply({}),
      [NPM("none")]: jsonReply({ objects: [] }),
      [ARX("junk")]: reply(200, { "content-type": "text/html" }, "<!DOCTYPE html><html><body>Service temporarily unavailable</body></html>"),
      [ARX("walled")]: reply(200, { "content-type": "text/html" }, "<html><head><title>Attention Required! | Cloudflare</title></head><body>You have been blocked</body></html>"),
      [ARX("none")]: xml('<feed xmlns="http://www.w3.org/2005/Atom"><title>arXiv Query</title></feed>'),
    },
  });
  try {
    const ask = (source, query) => f.engine.search(call({ source, query }));
    for (const source of ["hn", "github", "packages", "arxiv"]) {
      const r = await ask(source, "junk");
      assert.deepEqual([source, r.ok, r.status], [source, false, "failed"]);
    }
    const walled = await ask("arxiv", "walled");
    assert.deepEqual([walled.ok, walled.status], [false, "blocked"]);
    for (const [source, query] of [["hn", "none"], ["github", "nothing"], ["packages", "none"], ["arxiv", "none"]]) {
      const r = await ask(source, query);
      assert.deepEqual([source, r.ok, r.status, r.results], [source, true, "empty", []]);
    }
  } finally {
    await f.cleanup();
  }
});

test("a known gap in an answer that still has usable results is `partial` with the reason: deps.dev version details missing, the Architect's code search failing next to an empty skills index, a Polymarket history with no `history` list", async () => {
  // deps.dev: the package is found, its version details are not (licence and advisories are missing)
  const f = await fixture({
    routes: {
      [`${DEPS}/NPM/packages/react`]: json(depsPackage("NPM", "react", [["19.1.0", "2025-03-28T19:59:42Z", true]])),
      [`${DEPS}/NPM/packages/react/versions/19.1.0`]: reply(500, {}, "down"),
    },
  });
  try {
    const r = await f.engine.search(call({ source: "packages", query: "npm:react" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "partial");
    assert.equal(r.results[0].version, "19.1.0", "the package line stands");
    assert.equal(r.results[0].license, null);
    assert.match(r.note, /Licence and advisories are missing.*status 500/);
  } finally {
    await f.cleanup();
  }
  // the skills source: an index with no hit and a code search that failed is not "nothing matched"
  const noSkills = async (file, args, opts) => (file === "npm" ? skillsExec([])(file, args, opts) : { stdout: 'No skills found for "cro"' });
  const g = await fixture({ secrets: [{ key: "GITHUB_TOKEN", scope: "shared", value: "ghp_x" }], routes: { "*": reply(422, { "content-type": "application/json" }, "{}") }, engineExtra: { exec: noSkills } });
  try {
    const r = await g.engine.search(call({ source: "skills", query: "cro" }));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.results, []);
    assert.equal(r.status, "partial");
    assert.match(r.note, /Code search for SKILL\.md files on GitHub failed/);
  } finally {
    await g.cleanup();
  }
  // Polymarket: `{}` instead of `{ data: [...] }` is a failed lookup; `{ data: [] }` is a valid empty series
  const h = await fixture({ now: () => PM_NOW, routes: { [PM_URL]: jsonReply(PM_SEARCH), [pmHistoryUrl(pmM1)]: jsonReply({}), [pmHistoryUrl(pmM2)]: jsonReply(pmSeries([])), [pmHistoryUrl(pmM3)]: jsonReply(pmSeries([])) } });
  try {
    const r = await h.engine.search(call({ source: "polymarket", query: "bitcoin price" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.status, "partial");
    assert.match(r.note, /Price history is missing for 1 of 3 markets/);
  } finally {
    await h.cleanup();
  }
});

test("x search with days compares the post's FULL timestamp: a post from the morning of the cutoff day is outside an evening cutoff, one just after it is inside; a window with nothing left says it only checked the returned sample", async () => {
  const NOWX = Date.UTC(2026, 11, 9, 20); // 1 day back = 2026-12-08T20:00Z
  const created = (iso) => fxReply({ tweet: { ...JSON.parse(FX_JACK).tweet, created_timestamp: Date.parse(iso) / 1000 } });
  const f = await fixture({
    now: () => NOWX,
    secrets: braveSecrets,
    routes: {
      [BRAVE]: braveItems([status("early", "1111111"), status("late", "2222222")]),
      "https://api.fxtwitter.com/early/status/1111111": created("2026-12-08T08:00:00Z"), // same DAY as the cutoff, 12 hours before it
      "https://api.fxtwitter.com/late/status/2222222": created("2026-12-08T20:00:01Z"), // one second after the cutoff
    },
  });
  try {
    const r = await f.engine.search(call({ source: "x", query: "recent posts", days: 1 }));
    assert.deepEqual(r.results.map((x) => x.url), [status("late", "2222222")]);
    assert.equal(r.results[0].date, "2026-12-08", "the display stays a day");
    assert.equal(r.status, "ok", "a window that kept a post needs no sample warning");
  } finally {
    await f.cleanup();
  }
  // everything of the sample is before the cutoff: partial with a sample note — not an empty window
  const g = await fixture({
    now: () => NOWX,
    secrets: braveSecrets,
    routes: { [BRAVE]: braveItems([status("early", "1111111")]), "https://api.fxtwitter.com/early/status/1111111": created("2026-12-08T19:59:59Z") },
  });
  try {
    const r = await g.engine.search(call({ source: "x", query: "recent posts", days: 1 }));
    assert.deepEqual([r.ok, r.results.length, r.status], [true, 0, "partial"]);
    assert.match(r.note, /checked in the 1 post this search returned, and none is inside them.*doesn't show nothing was posted/);
  } finally {
    await g.cleanup();
  }
});

test("reddit search with days: a window with nothing in it is `partial` with a coverage note, not an exhaustive `empty`, and still says the provider applied the window", async () => {
  const f = await fixture({ now: () => NOW, secrets: braveSecrets, routes: { [BRAVE]: braveReply([]) } });
  try {
    const r = await f.engine.search(call({ source: "reddit", query: "agents", days: 1 }));
    assert.deepEqual([r.ok, r.results.length, r.status], [true, 0, "partial"]);
    assert.match(r.note, /Brave Search returned nothing from reddit\.com.*coverage is thin/);
    assert.deepEqual(r.window, { days: 1, applied: "provider" });
  } finally {
    await f.cleanup();
  }
});

test("the recorded YouTube player fixture holds no live signature: every caption address carries an inert signature, event id and expiry, and is still forwarded byte for byte", async () => {
  assert.ok(YT_CAPTIONS.length >= 3);
  for (const track of YT_CAPTIONS) {
    const q = new URL(track.baseUrl).searchParams;
    assert.match(q.get("signature"), /^0+\.0+$/, "the signature is a placeholder");
    assert.match(q.get("ei"), /^A+$/, "the per-request event id is a placeholder");
    assert.ok(Number(q.get("expire")) * 1000 < Date.UTC(2024, 0, 1), "the expiry is long past, not a live one");
  }
  const f = await fixture({ routes: ytRoutes() });
  try {
    const r = await f.engine.fetch(call({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }));
    assert.equal(r.ok, true, r.error);
    assert.equal(f.calls[1].url, YT_CAPTIONS[0].baseUrl, "forwarded byte for byte");
  } finally {
    await f.cleanup();
  }
});

test("github: a shared token can see private and internal repositories, but only public ones are returned, recorded or cached — repository search and the skills source's code search alike", async () => {
  const vis = (name, over) => repoItem({ full_name: `acme/${name}`, html_url: `https://github.com/acme/${name}`, ...over });
  const items = [
    vis("pub", { private: false, visibility: "public" }),
    vis("secret-repo", { private: true, visibility: "private" }),
    vis("internal-repo", { private: false, visibility: "internal" }),
    vis("flag-only", { private: true }),
  ];
  const file = (name, repository) => ({ name: "SKILL.md", path: `skills/${name}/SKILL.md`, html_url: `https://github.com/acme/${name}/blob/main/skills/${name}/SKILL.md`, repository: { full_name: `acme/${name}`, description: "d", ...repository } });
  const code = [file("pub", { private: false, visibility: "public" }), file("secret-repo", { private: true, visibility: "private" }), file("internal-repo", { private: false, visibility: "internal" })];
  const f = await fixture({
    secrets: [{ key: "GITHUB_TOKEN", scope: "shared", value: "ghp_secretvalue" }],
    engineExtra: { exec: skillsExec([]) },
    routes: { "*": (req) => (new URL(req.url).pathname === "/search/code" ? ghJson({ items: code }) : ghJson({ items })) },
  });
  try {
    const r = await f.engine.search(call({ source: "github", query: "cro" }));
    assert.deepEqual(r.results.map((x) => x.title), ["acme/pub"]);
    // the cache holds the filtered answer: a second identical search (served from it, with no request) has no private repository either
    const again = await f.engine.search(call({ source: "github", query: "cro" }));
    assert.deepEqual(again.results.map((x) => x.title), ["acme/pub"]);
    assert.equal(f.calls.length, 1);
    assert.ok(!JSON.stringify(await f.engine.searchesOf("ses_child")).includes("secret-repo"), "the search record holds no private repository");
    const skills = await f.engine.search(call({ source: "skills", query: "cro" }));
    const titles = skills.results.map((x) => x.title ?? x.ref);
    assert.ok(titles.some((t) => t === "acme/pub — skills/pub/SKILL.md"));
    assert.ok(!JSON.stringify(skills).includes("secret-repo") && !JSON.stringify(skills).includes("internal-repo"));
  } finally {
    await f.cleanup();
  }
});
