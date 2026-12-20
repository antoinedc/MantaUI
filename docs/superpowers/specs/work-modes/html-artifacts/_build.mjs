// Builds the self-contained HTML mockups for the HTML-artifacts proposal
// (docs/superpowers/specs/2026-12-20-html-artifacts-proposal.md).
// Run: node docs/superpowers/specs/work-modes/html-artifacts/_build.mjs
// Each output file is standalone (inline CSS/JS, no network). Mockup only, no product code.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const MARK = readFileSync(join(here, "_mark.b64"), "utf8").trim();
const VERSION = "Version 3 · 20 Dec 2026 · after your second review";

const ic = {
  home: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2.5 7 8 2.5 13.5 7v6.5h-11z"/></svg>',
  team: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2 13c.5-2 2-3 4-3s3.5 1 4 3M10 10.2c1.8 0 3.2.9 3.8 2.8"/><path d="M6 3.7a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 0 0 0-4.6zM11.5 4.7a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z"/></svg>',
  box: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2.5 5.5 8 2.5l5.5 3v5L8 13.5l-5.5-3z"/><path d="M2.5 5.5 8 8.5l5.5-3M8 8.5v5"/></svg>',
  clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3l2 1.5"/></svg>',
  gear: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/></svg>',
  doc: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4 2.5h5.5L12 5v8.5H4z"/><path d="M9.5 2.5V5H12"/></svg>',
  pageI: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6h11M5 8.5h3M5 10.5h6"/></svg>',
  link: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1"/></svg>',
  file: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4 2.5h5.5L12 5v8.5H4z"/></svg>',
  book: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 3.5c2-.8 3.5-.6 5 .5 1.5-1.1 3-1.3 5-.5v9c-2-.8-3.5-.6-5 .5-1.5-1.1-3-1.3-5-.5z"/><path d="M8 4v9"/></svg>',
  expand: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9"/></svg>',
  collapse: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M13 7H9V3M9 7l4.5-4.5M3 9h4v4M7 9l-4.5 4.5"/></svg>',
  pin: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 3.5h10v7H8l-3 2.5v-2.5H3z"/></svg>',
  mic: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="6" y="2" width="4" height="7.5" rx="2"/><path d="M3.5 8a4.5 4.5 0 0 0 9 0M8 12.5V14"/></svg>',
  share: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 10V2.5M5 5.5l3-3 3 3M3.5 8.5v5h9v-5"/></svg>',
  hist: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.5H5M8 5v3l2 1"/></svg>',
  chat: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z"/></svg>',
  back: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m10 3-5 5 5 5"/></svg>',
  shield: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 2 3 4v4c0 3 2.2 5 5 6 2.8-1 5-3 5-6V4z"/></svg>',
  ext: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M9 2.5h4.5V7M13.5 2.5 8 8M6 3.5H2.5v10h10V10"/></svg>',
  check: '<svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m2.5 6.5 2.3 2.3 4.7-5"/></svg>',
  x: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  copy: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5v-3h-8v8h3"/></svg>',
  play: '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M5 3.5v9l7-4.5z"/></svg>',
};

// ---------------------------------------------------------------- CSS (shared)
const CSS = `
:root{color-scheme:light dark;--d-bg:light-dark(#F5F6F8,#0B0E13);--d-tx:light-dark(#1D2430,#DCE2EA);--d-mu:light-dark(#5B6575,#98A2B3);--d-line:light-dark(#DDE2E9,#262D38);--d-card:light-dark(#FFFFFF,#131821)}
*{box-sizing:border-box}
body{margin:0;background:var(--d-bg);color:var(--d-tx);font:14px/1.55 "Inter Variable",Inter,-apple-system,system-ui,sans-serif}
.doc{max-width:1120px;margin:0 auto;padding:28px 0 8px}
.doc h1{font:650 24px/1.25 inherit;margin:0 0 4px;letter-spacing:-.015em}
.doc .sub{color:var(--d-mu);margin:0 0 14px}
.doc h2{font:600 15px/1.3 inherit;margin:20px 0 8px}
.doc ul{margin:0;padding-left:20px}.doc li{margin:3px 0}
.doc a{color:light-dark(#1764D8,#5AA2FF)}
.doc code{font:12.5px ui-monospace,Menlo,monospace;background:var(--d-card);border:1px solid var(--d-line);border-radius:4px;padding:0 4px}
.ver{margin:0 0 12px;padding:6px 10px;border-radius:8px;background:light-dark(#FDF4FF,#2A1030);color:light-dark(#701A75,#F5D0FE);font-size:13px;border:1px solid light-dark(#F0ABFC,#86198F)}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:13px;color:var(--d-mu)}
.ctl{position:sticky;top:0;z-index:100;max-width:1120px;margin:16px auto 0;display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;padding:10px 12px;border-radius:10px;background:#16161A;color:#ddd;font-size:12.5px;box-shadow:0 8px 24px -10px rgb(0 0 0/.5)}
.ctl b{color:#F0ABFC;font-weight:650}
.ctl .g{display:flex;gap:4px;align-items:center;flex-wrap:wrap}
.ctl button{background:#2A2A30;border:0;color:#eee;border-radius:6px;padding:4px 9px;cursor:pointer;font:inherit}
.ctl button[aria-pressed=true]{background:#F5F5F7;color:#111}
.ctl button:focus-visible{outline:2px solid #F0ABFC;outline-offset:2px}
.wins{max-width:1120px;margin:0 auto;padding:12px 0 60px;display:grid;gap:26px}
.frame{margin:0}.frame figcaption{font:600 12px inherit;color:var(--d-mu);margin:0 0 8px;text-transform:uppercase;letter-spacing:.06em}
.notes{max-width:1120px;margin:0 auto 60px;font-size:13.5px}
.notes table{border-collapse:collapse;width:100%;background:var(--d-card);border:1px solid var(--d-line);border-radius:10px;overflow:hidden}
.notes th,.notes td{text-align:left;vertical-align:top;padding:8px 12px;border-top:1px solid var(--d-line)}.notes tr:first-child th,.notes tr:first-child td{border-top:0}
.notes th{font-weight:600;width:220px}

/* markers for the reader of the mockup, in a colour the product never uses */
.new,.prop{display:inline-block;font:700 9.5px/1 var(--sans,inherit);letter-spacing:.04em;text-transform:uppercase;border-radius:3px;padding:3px 4px;margin-left:6px;vertical-align:2px;white-space:nowrap}
.new{background:#C026D3;color:#fff}
.prop{background:transparent;color:light-dark(#A21CAF,#F0ABFC);box-shadow:inset 0 0 0 1px currentColor}

/* ---------------- the window (chrome D: B's colours, A's layout) ---------------- */
.win{
--canvas:light-dark(#F3F6FA,#0D1118);--card:light-dark(#FFFFFF,#151A23);--sunk:light-dark(#EBF0F6,#111620);--hover:light-dark(#F0F4F9,#1B212C);
--line:light-dark(#E2E8F0,#252C38);--line2:light-dark(#CFD8E3,#323B49);--strong:light-dark(#76849A,#627086);
--tx1:light-dark(#141B26,#E7ECF3);--tx2:light-dark(#475366,#AAB4C3);--tx3:light-dark(#5F6D80,#8590A1);
--accent:light-dark(#1764D8,#5AA2FF);--accent-bg:light-dark(#E8F1FE,#14243F);--on-accent:light-dark(#FFFFFF,#0D1118);
--brand-2:#3FD2FF;--brand-grad:linear-gradient(120deg,#3FD2FF 0%,#1D6FE6 60%,#125DCE 100%);
--ok:light-dark(#127A52,#4FCB91);--ok-bg:light-dark(#E7F6EF,#132A20);
--wait:light-dark(#8A5800,#E5B85C);--wait-bg:light-dark(#FBF2DF,#2B2414);--danger:light-dark(#C0352B,#F17D72);--danger-bg:light-dark(#FCECEA,#2E1715);
--shadow-sm:light-dark(0 1px 2px rgb(16 40 80/.05),0 1px 2px rgb(0 0 0/.4));
--sans:"Inter Variable",Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;--mono:"SF Mono",ui-monospace,Menlo,Consolas,monospace;
--sbw:236px;--topH:52px;--ease:cubic-bezier(.2,.8,.2,1);
--mark:url(${MARK});
position:relative;width:1120px;height:720px;border-radius:12px;overflow:hidden;display:flex;color:var(--tx1);
font:14px/1.5 var(--sans);font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;text-align:left;
box-shadow:0 30px 70px -30px rgb(10 20 40/.45),0 0 0 1px rgb(10 20 40/.16);
background-color:var(--canvas);
background-image:radial-gradient(460px 280px at 440px -50px,color-mix(in srgb,var(--brand-2) var(--glow),transparent),transparent 75%),linear-gradient(100deg,var(--sunk) 0,var(--sunk) 150px,var(--canvas) 560px);background-repeat:no-repeat}
.win.light{color-scheme:light;--glow:14%}.win.dark{color-scheme:dark;--glow:12%}
.win *{box-sizing:border-box}
.win button,.win input,.win textarea,.win select{font:inherit;color:inherit}
.win :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.win a{color:var(--accent);text-decoration:none}.win a:hover{text-decoration:underline}
.tl{position:absolute;left:14px;top:14px;display:flex;gap:8px;z-index:40;pointer-events:none}
.tl i{width:12px;height:12px;border-radius:50%;background:#FF5F57}.tl i+i{background:#FEBC2E}.tl i+i+i{background:#28C840}
.sidebar{width:var(--sbw);flex:none;display:flex;flex-direction:column;min-height:0}
.dragstrip{height:48px;flex:none}
.side{flex:1;min-height:0;display:flex;flex-direction:column;gap:2px;padding:0 10px 12px;overflow:hidden;font-size:14px}
.brand{display:flex;align-items:center;gap:10px;padding:4px 10px 14px;font:650 15px var(--sans);letter-spacing:-.01em}
.mark{display:inline-block;background:var(--mark) center/contain no-repeat;flex:none;width:26px;height:17px}
.grp{display:flex;align-items:center;padding:14px 10px 6px;font:500 12px var(--sans);color:var(--tx3)}
.nav{display:flex;align-items:center;gap:10px;min-height:32px;padding:6px 10px;border:0;border-radius:8px;background:none;color:var(--tx2);text-align:left;cursor:pointer;flex:none;width:100%}
.nav:hover{background:var(--hover)}
.nav[aria-current=page]{background:var(--card);color:var(--tx1);font-weight:550;box-shadow:0 0 0 1px var(--line),0 1px 2px rgb(16 40 80/.06)}
.nav>svg{width:16px;height:16px;flex:none;color:var(--tx3)}
.lg{width:18px;display:grid;place-items:center;flex:none}
.logo{display:inline-block;width:18px;height:12px;flex:none;-webkit-mask:var(--mark) center/contain no-repeat;mask:var(--mark) center/contain no-repeat;background:var(--c,var(--tx3))}
.logo.run{--c:var(--accent)}.logo.ok{--c:var(--ok)}.logo.bad{--c:var(--danger)}.logo.idle{opacity:.45}.logo.you{--c:var(--accent)}
.cnt{margin-left:auto;font:600 11.5px var(--sans);color:var(--accent);background:var(--accent-bg);border-radius:10px;padding:1px 7px}
.cnt.ok{background:var(--ok-bg);color:var(--ok)}.cnt.bad{background:var(--danger-bg);color:var(--danger)}
.bottom{margin-top:auto;padding-top:8px}
.main{flex:1;min-width:0;display:flex;flex-direction:column;position:relative}
.stage{flex:1;min-height:0;position:relative;display:flex;flex-direction:column}
.top{position:absolute;top:0;left:0;right:12px;z-index:4;display:flex;align-items:center;gap:10px;height:var(--topH);padding:0 32px;font-size:13px;color:var(--tx3);white-space:nowrap}
.top b{color:var(--tx1);font-weight:550}
.top .tb{display:inline-flex;align-items:center;gap:6px;border:0;background:none;color:var(--tx2);cursor:pointer;padding:4px 8px;border-radius:6px}.top .tb:hover{background:var(--hover);color:var(--tx1)}
.seg{display:inline-flex;padding:2px;border-radius:9px;background:var(--sunk);margin-left:auto;flex:none}
.seg button{padding:4px 12px;border:0;border-radius:7px;background:none;color:var(--tx2);font-size:13px;cursor:pointer;white-space:nowrap}
.seg [aria-current=page]{background:var(--card);color:var(--tx1);box-shadow:0 1px 2px rgb(16 40 80/.1);font-weight:550}
.screen{flex:1;min-height:0;overflow:auto;padding-top:var(--topH)}
.page{max-width:820px;margin:0 auto;padding:16px 32px 120px}
.win h1{margin:0;font:620 27px/1.2 var(--sans);letter-spacing:-.018em;display:flex;align-items:center;gap:12px}
.lede{margin:8px 0 0;font-size:15px;color:var(--tx2)}
.sec{margin:28px 0 0}
.sec h2,.h2{margin:0 0 10px;font:600 13px/1.3 var(--sans);color:var(--tx2)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow-sm)}
.btn{display:inline-flex;align-items:center;gap:6px;min-height:32px;padding:6px 12px;border:1px solid var(--line2);border-radius:8px;background:var(--card);font:550 13px var(--sans);box-shadow:var(--shadow-sm);cursor:pointer;white-space:nowrap}
.btn:hover{background:var(--hover)}
.btn.p{border-color:var(--accent);background:var(--accent);color:var(--on-accent)}.btn.p:hover{filter:brightness(1.06)}
.btn.ghost{border-color:transparent;background:none;box-shadow:none;color:var(--tx2)}.btn.ghost:hover{background:var(--hover);color:var(--tx1)}
.btn.sm{min-height:28px;padding:3px 9px;font-size:12.5px}
.btn[aria-pressed=true]{background:var(--accent-bg);border-color:var(--accent);color:var(--accent)}
.btn:disabled{opacity:.55;cursor:default}
.ib{display:inline-grid;place-items:center;width:30px;height:30px;border:0;border-radius:7px;background:none;color:var(--tx3);cursor:pointer;flex:none}
.ib:hover{background:var(--hover);color:var(--tx1)}
.pill{display:inline-flex;align-items:center;gap:6px;padding:2px 9px 2px 7px;border-radius:99px;font:550 12px var(--sans);background:var(--sunk);color:var(--tx2);white-space:nowrap}
.pill i{width:7px;height:7px;border-radius:50%;background:currentColor}
.pill.you{background:var(--accent-bg);color:var(--accent)}.pill.ok{background:var(--ok-bg);color:var(--ok)}.pill.wait{background:var(--wait-bg);color:var(--wait)}.pill.bad{background:var(--danger-bg);color:var(--danger)}
.muted{color:var(--tx3)}.small{font-size:12.5px}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin:16px 0 12px;align-items:center}
.chip{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--line);border-radius:99px;background:var(--card);font-size:13px;color:var(--tx2);cursor:pointer}
.chip span{color:var(--tx3);font-size:12px}
.chip[aria-pressed=true]{border-color:var(--accent);background:var(--accent-bg);color:var(--accent);font-weight:550}
.arow{display:grid;grid-template-columns:36px minmax(0,1fr) auto;gap:14px;align-items:center;padding:13px 18px;border-top:1px solid var(--line)}.arow:first-child{border-top:0}
.akind{width:36px;height:36px;display:grid;place-items:center;border-radius:10px;background:var(--sunk);color:var(--tx2)}
.atitle{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}.atitle:hover{color:var(--accent)}
.am{font-size:12.5px;color:var(--tx3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag{display:inline-block;padding:0 6px;border-radius:5px;background:var(--sunk);color:var(--tx2);font:550 11.5px/18px var(--sans);margin-right:4px}
.arow.hl{background:color-mix(in srgb,var(--accent-bg) 55%,transparent)}

/* ---------------- side panel (Sheet) and expanded ---------------- */
.scrim{position:absolute;inset:0;background:rgb(13 20 35/.2);z-index:20;display:none}
.sheet{position:absolute;top:0;right:0;bottom:0;width:520px;z-index:21;background:var(--card);border-left:1px solid var(--line);box-shadow:-20px 0 40px -20px rgb(16 40 80/.3);display:none;flex-direction:column;min-height:0}
.win[data-panel=side] .scrim,.win[data-panel=expanded] .scrim{display:block}
.win[data-panel=side] .sheet,.win[data-panel=expanded] .sheet{display:flex}
.win[data-panel=expanded] .sheet{width:calc(100% - var(--sbw));border-left:0}
.sh-head{position:relative;padding:18px 24px 14px;border-bottom:1px solid var(--line);flex:none}
.sh-tools{position:absolute;top:12px;right:14px;display:flex;gap:2px}
.sh-title{margin:8px 0 2px;font:620 18px/1.3 var(--sans);letter-spacing:-.01em;padding-right:80px}
.sh-sub{color:var(--tx3);font-size:12.5px}
.sh-body{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column}
.win[data-panel=expanded] .sh-head{padding-inline:32px}
.ex-only{display:none}.win[data-panel=expanded] .ex-only{display:inline-grid}.win[data-panel=expanded] .side-only{display:none}

/* ---------------- page viewer ---------------- */
.pv{display:flex;flex-direction:column;flex:1;min-height:0}
.pv-bar{display:flex;align-items:center;gap:6px;padding:8px 16px;border-bottom:1px solid var(--line);flex:none;position:relative}
.win[data-panel=expanded] .pv-bar{padding-inline:24px}
.pv-bar .sp{flex:1}
.pv-cols{flex:1;min-height:0;display:flex}
.pv-main{flex:1;min-width:0;display:flex;flex-direction:column;min-height:0}
.pv-scroll{flex:1;min-height:0;overflow:auto;background:var(--sunk);padding:14px}
.win[data-panel=expanded] .pv-scroll{padding:20px 28px}
.pv-meta{display:flex;align-items:center;gap:6px;margin:8px 2px 0;font-size:11.5px;color:var(--tx3)}
.pv-meta .sp{flex:1}
.oldv{display:none;align-items:center;gap:10px;padding:7px 16px;background:var(--wait-bg);color:var(--tx1);font-size:12.5px;flex:none}
.oldv::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--wait)}
.win[data-pstate=old] .oldv{display:flex}
/* loading / error placeholders inside the frame area */
.pv-ph{display:none;place-items:center;height:340px;border-radius:10px;border:1px dashed var(--line2);background:var(--card);color:var(--tx3);text-align:center;font-size:13px;gap:10px}
.win[data-pstate=loading] .pv-ph.ld,.win[data-pstate=error] .pv-ph.er{display:grid}
.win[data-pstate=loading] .gp-wrap,.win[data-pstate=error] .gp-wrap{display:none}
.spin{width:18px;height:18px;border-radius:50%;border:2px solid var(--line2);border-top-color:var(--accent);animation:spin .8s linear infinite;margin:0 auto}
@keyframes spin{to{transform:rotate(360deg)}}
/* the generated page (its own design, not the app's: it stays light in a dark app) */
.gp-wrap{position:relative;border-radius:10px;overflow:hidden;box-shadow:0 0 0 1px var(--line),0 6px 18px -10px rgb(16 40 80/.25);background:#fff;color-scheme:light}
.gp{font:15px/1.55 -apple-system,"Segoe UI",system-ui,sans-serif;color:#1F2A24;padding:34px 36px 40px;background:#FFFDF8}
.gp .gp-brand{display:flex;align-items:center;gap:8px;font:700 15px/1 system-ui;color:#0E7A57;margin:0 0 26px}
.gp .gp-brand i{width:18px;height:18px;border-radius:5px;background:#0E9F6E}
.gp h3{font:700 28px/1.15 Georgia,"Times New Roman",serif;margin:0 0 8px;letter-spacing:-.01em;color:#13201A}
.gp .gp-sub{margin:0 0 22px;color:#4A5A52;max-width:46ch}
.gp .gp-grid{display:grid;grid-template-columns:minmax(0,1fr) 210px;gap:22px}
.win[data-panel=side] .gp .gp-grid{grid-template-columns:1fr}
.win[data-panel=side] .gp .gp-art{display:none}
.gp .gp-prog{height:8px;border-radius:99px;background:#E6EEE9;margin:0 0 6px;overflow:hidden}.gp .gp-prog i{display:block;height:100%;width:40%;background:#0E9F6E}
.gp .gp-pl{font-size:12.5px;color:#5D6D65;margin:0 0 12px}
.gp ol{list-style:none;margin:0 0 22px;padding:0;display:grid;gap:8px}
.gp li{display:flex;gap:10px;align-items:center;padding:10px 12px;border:1px solid #E3EAE5;border-radius:10px;background:#fff}
.gp li b{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;background:#E6F5EE;color:#0E7A57;font-size:12px;flex:none}
.gp li.dn b{background:#0E9F6E;color:#fff}.gp li.dn span{color:#6B7A72;text-decoration:line-through}
.gp .gp-cta{display:flex;gap:16px;align-items:center}
.gp .gp-btn{display:inline-block;background:#0E9F6E;color:#fff;border-radius:9px;padding:10px 18px;font-weight:650}
.gp .gp-skip{color:#3F6B57;text-decoration:underline;text-underline-offset:3px}
.gp .gp-art{border-radius:14px;background:linear-gradient(160deg,#E6F5EE,#FFF4DA);min-height:230px;display:grid;place-items:center;color:#0E7A57;font:600 13px system-ui}
.gp .gp-foot{margin-top:26px;font-size:12px;color:#7A8880}.gp .gp-foot a{color:#0E7A57}
/* v4 differences (after the agent regenerated) */
.gp .v4{display:none}.win[data-ver=v4] .gp .v4{display:revert}.win[data-ver=v4] .gp .v3{display:none}

/* ---------------- feedback (pins) ---------------- */
.fbk{display:none}
.win[data-fb=on] .fbk{display:revert}
[data-fbid]{position:relative}
.win[data-fb=on] [data-fbid]{outline:2px dashed color-mix(in srgb,var(--accent) 70%,transparent);outline-offset:4px;border-radius:6px;cursor:pointer}
.win[data-fb=on] .gp{cursor:crosshair}
.mk{position:absolute;z-index:3;display:grid;place-items:center;width:24px;height:24px;border-radius:50% 50% 50% 2px;border:0;background:var(--accent);color:var(--on-accent);font:700 12px/1 var(--sans);box-shadow:0 2px 6px rgb(16 40 80/.35),0 0 0 2px #fff;cursor:pointer;padding:0}
.mk.ask{background:#fff;color:var(--accent);box-shadow:0 2px 6px rgb(16 40 80/.25),inset 0 0 0 2px var(--accent)}
.mk.sent{background:#7C8899;color:#fff}
.mk.res{background:var(--ok);color:#fff;opacity:.9;box-shadow:0 2px 6px rgb(16 40 80/.35),0 0 0 2px #fff}
.win:not([data-fb=on]) .mk{display:none}
.win[data-hideold=on] .mk.res{display:none}
.mk.free{border-radius:50% 50% 50% 2px}
.pop{position:absolute;z-index:6;width:300px;background:var(--card);color:var(--tx1);border:1px solid var(--line2);border-radius:12px;box-shadow:0 16px 40px -12px rgb(16 40 80/.4);padding:12px;display:none;font:14px/1.45 var(--sans);color-scheme:inherit}
.pop.on{display:block}
.pop .ph{display:flex;align-items:center;gap:8px;font:600 13px var(--sans)}
.pop .ph .n{display:grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--accent);color:var(--on-accent);font-size:11px}
.pop .askq{margin:6px 0 8px;font-size:12.5px;color:var(--tx2)}
.pop .askq b{font-weight:550;color:var(--tx1)}
.pop textarea,.cmp textarea{width:100%;min-height:64px;resize:vertical;border:1px solid var(--line2);border-radius:9px;background:var(--card);padding:7px 9px;font-size:13.5px}
.pop textarea:focus,.cmp textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-bg)}
.pop .pf{display:flex;gap:6px;align-items:center;margin-top:8px}.pop .pf .sp{flex:1}
.rec{display:none;align-items:center;gap:8px;min-height:64px;border:1px solid var(--danger);border-radius:9px;padding:6px 10px;background:var(--danger-bg)}
.pop.recording textarea{display:none}.pop.recording .rec{display:flex}
.rec .dot{width:8px;height:8px;border-radius:50%;background:var(--danger);animation:blink 1s infinite}
@keyframes blink{50%{opacity:.3}}
.wave{display:flex;gap:2px;align-items:center;height:22px;flex:1}
.wave i{width:3px;border-radius:2px;background:var(--danger);animation:wv .9s ease-in-out infinite}
.wave i:nth-child(3n){animation-delay:.2s}.wave i:nth-child(3n+1){animation-delay:.4s}
@keyframes wv{50%{transform:scaleY(.4)}}
.vn{display:inline-flex;align-items:center;gap:6px;padding:3px 8px 3px 4px;border-radius:99px;background:var(--sunk);font-size:12px;color:var(--tx2);margin-top:4px}
.vn .pl{display:grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--accent);color:var(--on-accent)}
.vn .bars{display:flex;gap:1.5px;align-items:center;height:14px}.vn .bars i{width:2px;border-radius:1px;background:var(--tx3)}
/* notes pane (pin list) */
.np{position:absolute;z-index:7;top:44px;left:var(--npl,200px);width:340px;max-height:440px;display:none;flex-direction:column;background:var(--card);border:1px solid var(--line2);border-radius:12px;box-shadow:0 16px 40px -12px rgb(16 40 80/.4)}
.win[data-notes=open] .np{display:flex}
.notesbtn .cnum{display:inline-grid;place-items:center;min-width:18px;height:18px;padding:0 5px;border-radius:99px;background:var(--accent);color:var(--on-accent);font:700 11px var(--sans)}
.notesbtn .cnum.z{background:var(--sunk);color:var(--tx3)}
.np-h{padding:12px 16px 8px;display:flex;align-items:center;gap:8px;font:600 13px var(--sans)}
.np-h .c{color:var(--tx3);font-weight:500}
.np-l{flex:1;min-height:0;overflow:auto;padding:0 8px 8px}
.ni{display:grid;grid-template-columns:24px 1fr auto;gap:8px;padding:9px 8px;border-radius:9px;cursor:pointer;align-items:start}
.ni:hover{background:var(--hover)}
.ni .n{display:grid;place-items:center;width:22px;height:22px;border-radius:50% 50% 50% 2px;background:var(--accent);color:var(--on-accent);font:700 11px var(--sans);margin-top:1px}
.ni .n.ask{background:var(--card);color:var(--accent);box-shadow:inset 0 0 0 2px var(--accent)}
.ni .n.sent{background:#7C8899}.ni .n.res{background:var(--ok)}.ni .n.np2{background:var(--wait)}
.ni .w{font-size:12px;color:var(--tx3)}
.ni .tx{font-size:13px;color:var(--tx1)}
.ni .tx.q{color:var(--tx2);font-style:italic}
.np-sec{padding:10px 8px 4px;font:600 11.5px var(--sans);color:var(--tx3);text-transform:uppercase;letter-spacing:.05em;display:flex;align-items:center;gap:6px}
.np-sec button{margin-left:auto;text-transform:none;letter-spacing:0;font-weight:500;border:0;background:none;color:var(--accent);cursor:pointer;font-size:12px}
.np-empty{padding:14px 10px;color:var(--tx3);font-size:12.5px}
.sentline{display:none;gap:8px;align-items:flex-start;margin:6px 8px;padding:10px 12px;border-radius:10px;background:var(--ok-bg);color:var(--tx1);font-size:12.5px}
.sentline .ck{width:18px;height:18px;border-radius:50%;background:var(--ok);color:#fff;display:grid;place-items:center;flex:none}
/* composer docked under the page (global feedback) */
.cmp{flex:none;padding:10px 16px 14px;border-top:1px solid var(--line);background:var(--card)}
.win[data-panel=expanded] .cmp{padding-inline:24px}
.cmp form{display:flex;gap:8px;align-items:flex-end;border:1px solid var(--line2);border-radius:14px;padding:6px 6px 6px 12px;background:var(--card);box-shadow:0 10px 30px -18px rgb(16 60 140/.3)}
.cmp form:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-bg)}
.cmp textarea{border:0;min-height:32px;height:32px;padding:6px 0;box-shadow:none!important;resize:none;background:none}
.cmp .to{font-size:12px;color:var(--tx3);margin:0 2px 6px;display:flex;gap:6px;align-items:center}
.cmp .to .sp{flex:1}
.cmp .note{font-size:12.5px;margin:6px 2px 0;color:var(--tx2)}
.cmp .note.err{color:var(--danger)}
/* menus / popovers in the bar */
.menu{position:absolute;z-index:8;top:44px;min-width:250px;background:var(--card);border:1px solid var(--line2);border-radius:10px;box-shadow:0 16px 40px -12px rgb(16 40 80/.4);padding:6px;display:none}
.menu.on{display:block}
.mi{display:grid;grid-template-columns:1fr auto;gap:10px;width:100%;padding:7px 10px;border:0;background:none;border-radius:7px;text-align:left;cursor:pointer;font-size:13px}
.mi:hover{background:var(--hover)}.mi small{color:var(--tx3)}.mi[aria-current=true]{font-weight:600}
.share-pop{right:16px;width:340px;padding:14px}
.share-pop h4{margin:0 0 4px;font:600 14px var(--sans)}
.share-pop p{margin:0 0 10px;font-size:12.5px;color:var(--tx2)}
.urlrow{display:flex;gap:6px;align-items:center}
.urlrow input{flex:1;min-width:0;border:1px solid var(--line2);border-radius:8px;padding:5px 8px;background:var(--sunk);font:12.5px var(--mono);color:var(--tx1)}
.sharedchip{display:none}
.win[data-share=shared] .sharedchip,.win[data-share=closed] .sharedchip{display:inline-flex}
/* toast */
.toast{position:absolute;left:50%;bottom:22px;transform:translateX(-50%);z-index:30;background:#16161A;color:#fff;font-size:13px;padding:8px 14px;border-radius:9px;box-shadow:0 10px 30px -10px rgb(0 0 0/.5);display:none;white-space:nowrap}
.toast.on{display:block}

/* ---------------- report page (routine) ---------------- */
.rp-head{display:flex;align-items:center;gap:12px;margin:6px 0 4px}
.rp-head .sp{flex:1}
.sw{display:inline-flex;align-items:center;gap:8px;font-size:13px;color:var(--tx2)}
.sw i{width:30px;height:18px;border-radius:99px;background:var(--accent);position:relative}.sw i::after{content:"";position:absolute;right:2px;top:2px;width:14px;height:14px;border-radius:50%;background:#fff}
.rc{padding:20px 22px 18px;margin-top:20px}
.rc h3{margin:8px 0 4px;font:620 19px/1.3 var(--sans);letter-spacing:-.01em}
.rc .runl{font-size:12.5px;color:var(--tx3)}
.rc .sum{margin:12px 0 0;color:var(--tx1)}
.md h4{font:600 14px var(--sans);margin:18px 0 6px}
.md ul,.md ol{margin:0;padding-left:20px}.md li{margin:3px 0;color:var(--tx1)}
.md p{margin:6px 0}
.emb{margin:16px 0 4px;border:1px solid var(--line);border-radius:12px;overflow:hidden;background:var(--card)}
.emb-h{display:flex;align-items:center;gap:8px;padding:8px 8px 8px 14px;border-bottom:1px solid var(--line);font-size:13px}
.emb-h b{font-weight:600}
.emb-h .sp{flex:1}
.emb-b{padding:0;background:#fff;color-scheme:light}
.emb-f{display:flex;gap:6px;align-items:center;padding:7px 14px;font-size:11.5px;color:var(--tx3);border-top:1px solid var(--line)}
.emb-ph{display:none;place-items:center;height:230px;color:var(--tx3);font-size:13px;text-align:center;gap:8px;background:var(--card)}
.win[data-embed=loading] .emb-ph.ld,.win[data-embed=error] .emb-ph.er{display:grid}
.win[data-embed=loading] .emb-b,.win[data-embed=error] .emb-b,.win[data-embed=none] .emb{display:none}
.fun{font:13px/1.4 -apple-system,"Segoe UI",system-ui,sans-serif;color:#1C2530;padding:18px 20px 16px;background:#fff}
.fun .ft{display:flex;align-items:baseline;gap:10px;margin:0 0 12px}
.fun .ft b{font-size:14px}.fun .ft span{color:#5A6676;font-size:12px}
.fun .row{display:grid;grid-template-columns:120px 1fr 88px;gap:10px;align-items:center;margin:6px 0}
.fun .lab{color:#334155}
.fun .bar{height:22px;border-radius:5px;background:#2563EB;position:relative}
.fun .bar.drop{background:#DC2626}
.fun .val{font-variant-numeric:tabular-nums;color:#0F172A}.fun .val small{color:#64748B;margin-left:4px}
.fun .key{display:flex;gap:14px;margin-top:10px;font-size:11.5px;color:#475569}.fun .key i{display:inline-block;width:10px;height:10px;border-radius:2px;background:#2563EB;margin-right:5px;vertical-align:-1px}.fun .key i.d{background:#DC2626}
.probs{margin-top:16px;border-top:1px solid var(--line);padding-top:12px}
.prob{display:flex;gap:10px;padding:6px 0;font-size:13.5px}.prob .pill{flex:none}
.dock{position:absolute;left:0;right:12px;bottom:0;padding:12px 32px 16px;background:linear-gradient(transparent,var(--canvas) 35%);z-index:3}
.dock form{max-width:756px;margin:0 auto;display:flex;gap:8px;align-items:center;border:1px solid var(--line2);border-radius:14px;padding:6px 6px 6px 12px;background:var(--card);box-shadow:0 10px 30px -14px rgb(16 60 140/.25)}
.dock input{flex:1;border:0;background:none;min-height:30px;font-size:14px}.dock input:focus{outline:none}

/* ---------------- research report ---------------- */
.rr{padding:22px 28px 40px;max-width:720px;margin:0 auto;width:100%}
.win[data-panel=side] .rr{padding:18px 24px 30px}
.rr h4{font:600 13px var(--sans);color:var(--tx2);margin:22px 0 8px;text-transform:none}
.rr .ans{font-size:15px;line-height:1.6;margin:0}
.fd{padding:12px 0;border-top:1px solid var(--line)}.fd:first-of-type{border-top:0}
.fd .cl{font-weight:550;margin:0 0 6px}
.fd blockquote{margin:0 0 6px;padding:2px 0 2px 12px;border-left:3px solid var(--line2);color:var(--tx2);font-size:13.5px}
.fd .src{font-size:12px;color:var(--tx3)}
.lib{display:grid;grid-template-columns:36px 1fr auto;gap:12px;align-items:center;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:var(--sunk);margin-top:6px}
.lib .ico{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;background:var(--card);color:var(--tx2)}
.lib .t{font-weight:600}.lib .m{font-size:12.5px;color:var(--tx3)}
.srcs{margin:0;padding-left:18px;font-size:13px}.srcs li{margin:3px 0}
.state-st,.state-thin{display:none}
.win[data-lib=stale] .state-st,.win[data-lib=thin] .state-thin{display:inline-flex}
.win[data-lib=stale] .state-fresh,.win[data-lib=thin] .state-fresh{display:none}
.win[data-rstate=loading] .rr-body{display:none}.rr-load{display:none;padding:60px;text-align:center;color:var(--tx3)}
.win[data-rstate=loading] .rr-load{display:block}

/* ---------------- transcript with inline HTML ---------------- */
.chat{max-width:760px;margin:0 auto;padding:12px 32px 150px;display:grid;gap:18px}
.msg.u{justify-self:end;max-width:78%;background:var(--card);border:1px solid var(--line);border-radius:14px 14px 4px 14px;padding:9px 13px}
.msg.a p{margin:0 0 8px}
.msg .who{font-size:12.5px;color:var(--tx3);margin:0 0 4px;display:flex;align-items:center;gap:6px}
.hx{margin:10px 0 6px;border:1px solid var(--line);border-radius:12px;overflow:hidden;background:var(--card);box-shadow:var(--shadow-sm)}
.hx-h{display:flex;align-items:center;gap:8px;padding:7px 8px 7px 12px;border-bottom:1px solid var(--line);font-size:13px}
.hx-h b{font-weight:600}.hx-h .sp{flex:1}
.hx-b{background:#fff;color-scheme:light;position:relative}
.hx-ph{display:none;place-items:center;color:var(--tx3);font-size:13px;text-align:center;background:var(--card)}
.win[data-snip=loading] .hx-ph.ld,.win[data-snip=error] .hx-ph.er{display:grid}
.win[data-snip=loading] .hx-b,.win[data-snip=error] .hx-b{display:none}
.hx-more{display:none;position:absolute;left:0;right:0;bottom:0;height:90px;background:linear-gradient(transparent,#fff 70%);align-items:end;justify-content:center;padding-bottom:12px}
.win[data-cap=on] .hx.capme .hx-b{max-height:300px;overflow:hidden}
.win[data-cap=on] .emb.capme .emb-b{max-height:330px;overflow:hidden}
.emb-b{position:relative}
.win[data-cap=on] .capme .hx-more{display:flex}
.less{display:none;justify-content:center;padding:6px 0 10px;background:#fff}
.win[data-cap=all] .capme .less{display:flex}
.tall{display:none}.win[data-cap=on] .tall,.win[data-cap=all] .tall,.sheet .tall{display:block}
.fun .tall .row{display:grid}
.sn{font:13px/1.4 -apple-system,"Segoe UI",system-ui,sans-serif;color:#1C2530;padding:14px 16px}
.sn .st{display:flex;align-items:baseline;gap:8px;margin:0 0 8px}.sn .st b{font-size:13.5px}.sn .st span{color:#64748B;font-size:12px}
.eo{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.eo .o{border:1px solid #E3E8EF;border-radius:10px;padding:14px;text-align:center;background:#FBFCFE}
.eo .o .k{font:700 11px system-ui;color:#64748B;text-align:left;margin:0 0 8px}
.eo .o .ill{width:46px;height:46px;border-radius:12px;margin:4px auto 8px;background:linear-gradient(160deg,#E6F5EE,#FFF4DA)}
.eo .o h5{margin:0 0 4px;font:650 14px system-ui;color:#13201A}.eo .o p{margin:0 0 10px;color:#5D6D65;font-size:12px}
.eo .o .b{display:inline-block;background:#0E9F6E;color:#fff;border-radius:7px;padding:5px 10px;font-weight:600;font-size:12px}
.eo .o .b2{display:inline-block;border:1px solid #0E9F6E;color:#0E7A57;border-radius:7px;padding:4px 10px;font-weight:600;font-size:12px}
.chatc{position:absolute;left:0;right:12px;bottom:0;padding:12px 32px 16px;background:linear-gradient(transparent,var(--canvas) 35%);z-index:3}
.chatc form{max-width:696px;margin:0 auto;display:flex;gap:8px;align-items:center;border:1px solid var(--line2);border-radius:14px;padding:6px 6px 6px 12px;background:var(--card);box-shadow:0 10px 30px -14px rgb(16 60 140/.25)}
.chatc input{flex:1;border:0;background:none;min-height:30px;font-size:14px}.chatc input:focus{outline:none}
`;

// ---------------------------------------------------------------- shared runtime JS
const JS = `
const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];
// one window template, drawn twice (light, dark); the mock controls set data-* on both
function mount(){
  const t=$('#win');
  $$('.slot').forEach(slot=>{const w=t.content.firstElementChild.cloneNode(true);w.classList.add(slot.dataset.theme);slot.appendChild(w);});
  $$('.ctl button[data-k]').forEach(b=>b.addEventListener('click',()=>setK(b.dataset.k,b.dataset.v)));
  Object.entries(window.INIT||{}).forEach(([k,v])=>setK(k,v));
  $$('.win').forEach(wire);
}
function setK(k,v){
  $$('.win').forEach(w=>{w.dataset[k]=v;if(window.ON_SET)window.ON_SET(w,k,v)});
  $$('.ctl button[data-k="'+k+'"]').forEach(b=>b.setAttribute('aria-pressed',b.dataset.v===v));
}
function toast(w,msg){const t=$('.toast',w);if(!t)return;t.textContent=msg;t.classList.add('on');clearTimeout(t._h);t._h=setTimeout(()=>t.classList.remove('on'),2600)}
function wire(w){
  w.addEventListener('click',e=>{
    const a=e.target.closest('[data-act]');if(!a||!w.contains(a))return;
    const act=a.dataset.act;const f=window.ACTS&&window.ACTS[act];
    if(f){e.preventDefault();f(w,a,e)}
  });
  w.addEventListener('keydown',e=>{if(e.key==='Escape'){$$('.pop.on,.menu.on',w).forEach(p=>p.classList.remove('on'))}});
}
window.ACTS=Object.assign({
  'panel-open':(w)=>setK('panel','expanded'),
  'show-all':(w)=>setK('cap','all'),
  'show-less':(w)=>setK('cap','on'),
  'panel-close':(w)=>{setK('panel','closed')},
  'panel-expand':(w)=>setK('panel',w.dataset.panel==='expanded'?'side':'expanded'),
  'mock':(w,a)=>toast(w,a.dataset.msg||'Mock: not drawn in this mockup'),
  'menu':(w,a)=>{const m=$(a.dataset.menu,w);const was=m.classList.contains('on');$$('.menu.on',w).forEach(x=>x.classList.remove('on'));if(!was)m.classList.add('on')},
  'ver':(w,a)=>{$$('.menu.on',w).forEach(x=>x.classList.remove('on'));setK('pstate',a.dataset.v==='v3'?'ready':'old');$$('.verlabel',w).forEach(x=>x.textContent=a.dataset.v);},
  'latest':(w)=>{setK('pstate','ready');$$('.verlabel',w).forEach(x=>x.textContent='v3')},
  'retry':(w)=>{setK('pstate','loading');setTimeout(()=>setK('pstate','ready'),900)},
},window.ACTS||{});
document.addEventListener('DOMContentLoaded',mount);
`;

// ---------------------------------------------------------------- building blocks
const sidebar = (cur) => `
<aside class="sidebar" aria-label="Sidebar"><div class="dragstrip"></div><nav class="side" aria-label="Main">
<div class="brand"><span class="mark" aria-hidden="true"></span>Manta</div>
<button type="button" class="nav" ${cur === "home" ? 'aria-current="page"' : ""} data-act="mock">${ic.home}Home<span class="cnt">3</span></button>
<button type="button" class="nav" data-act="mock"><span class="lg"><span class="logo you" aria-hidden="true"></span></span>Manta<span class="muted small" style="margin-left:auto">your chat</span></button>
<div class="grp">Projects</div>
<button type="button" class="nav" ${cur === "envie" ? 'aria-current="page"' : ""} data-act="mock"><span class="lg"><i class="logo you"></i></span>Envie<span class="cnt">2</span><span class="cnt ok" style="margin-left:4px">2</span></button>
<button type="button" class="nav" data-act="mock"><span class="lg"><i class="logo run"></i></span>Leasebot</button>
<button type="button" class="nav" ${cur === "ronda" ? 'aria-current="page"' : ""} data-act="mock"><span class="lg"><i class="logo run"></i></span>Ronda<span class="cnt ok">1</span></button>
<button type="button" class="nav" ${cur === "mantaui" ? 'aria-current="page"' : ""} data-act="mock"><span class="lg"><i class="logo run"></i></span>MantaUI<span class="cnt ok">1</span></button>
<button type="button" class="nav" data-act="mock"><span class="lg"><i class="logo ok"></i></span>Tenanture</button>
<button type="button" class="nav" data-act="mock"><span class="lg"><i class="logo idle"></i></span>Cantina</button>
<div class="grp">Workspace</div>
<button type="button" class="nav" data-act="mock">${ic.team}Team</button>
<button type="button" class="nav" ${cur === "artifacts" ? 'aria-current="page"' : ""} data-act="mock">${ic.box}Artifacts</button>
<button type="button" class="nav" ${cur === "schedules" ? 'aria-current="page"' : ""} data-act="mock">${ic.clock}Schedules<span class="cnt bad">2</span></button>
<div class="bottom"><button type="button" class="nav" data-act="mock">${ic.gear}Settings</button></div>
</nav></aside>`;

const projectTop = (name, tab) => `<div class="top"><span>Projects</span><span aria-hidden="true">/</span><b>${name}</b>
<nav class="seg" aria-label="Project view">${["Overview", "Conversation", "Artifacts", "Sessions", "File explorer"].map((t) => `<button type="button" ${t === tab ? 'aria-current="page"' : ""} data-act="mock">${t}</button>`).join("")}</nav></div>`;

// The generated page (an onboarding checklist mockup made by @product-designer for Envie)
const genPage = () => `
<div class="gp-wrap"><div class="gp" data-act="free-pin">
 <div class="gp-brand"><i></i>envie</div>
 <div class="gp-grid"><div>
  <h3 data-fbid="headline" data-ask="Does this headline say what Envie does?"><span class="v3">Welcome to Envie</span><span class="v4">Get paid on time, every month</span></h3>
  <p class="gp-sub">Five short steps and your first invoice goes out on its own. You can stop at any step and come back later.</p>
  <div data-fbid="steps" data-ask="Are these the right five steps, in this order?">
   <div class="gp-prog"><i></i></div><p class="gp-pl">2 of 5 done</p>
   <ol><li class="dn"><b>1</b><span>Create your account</span></li><li class="dn"><b>2</b><span>Add your business details</span></li><li><b>3</b><span>Connect your bank</span></li><li><b>4</b><span>Import your clients</span></li><li><b>5</b><span>Send your first invoice</span></li></ol>
  </div>
  <div class="gp-cta"><span class="gp-btn" data-fbid="cta" data-ask="Is “Connect your bank” the right first action?">Connect your bank</span><span class="gp-skip v3" data-free="skip">Skip for now</span><span class="gp-skip v4">I'll do it later</span></div>
 </div><div class="gp-art">Illustration</div></div>
 <p class="gp-foot">Questions? <a href="https://envie.example/help" data-act="extlink">Read the setup guide</a></p>
</div>
<button type="button" class="mk ask" data-pin="1" data-act="pin" style="left:30px;top:84px" aria-label="Note 1: Headline, asked for feedback">1</button>
<button type="button" class="mk ask" data-pin="2" data-act="pin" style="left:30px;top:186px" aria-label="Note 2: The five steps, asked for feedback">2</button>
<button type="button" class="mk ask" data-pin="3" data-act="pin" style="left:30px;top:452px" aria-label="Note 3: Connect your bank, asked for feedback">3</button>
<button type="button" class="mk free" data-pin="4" data-act="pin" style="left:262px;top:448px;display:none" aria-label="Note 4: free pin near Skip for now">4</button>
<div class="pop" role="dialog" aria-label="Note on this spot">
 <div class="ph"><span class="n">1</span><span class="pt">Headline</span><span style="flex:1"></span><button type="button" class="ib" style="width:24px;height:24px" data-act="pop-close" aria-label="Close">${ic.x}</button></div>
 <p class="askq"><b>@product-designer asks:</b> <span class="aq">Does this headline say what Envie does?</span></p>
 <textarea aria-label="Your note" placeholder="Type a note, or record one"></textarea>
 <div class="rec" role="status"><span class="dot"></span><span class="small">0:07</span><span class="wave">${"<i style='height:" + [8, 14, 20, 12, 18, 9, 16, 22, 11, 15, 7, 19, 13, 17, 10, 21].join("px'></i><i style='height:") + "px'></i>"}</span><button type="button" class="btn sm" data-act="rec-stop">Stop</button></div>
 <div class="pf"><button type="button" class="ib" data-act="rec" aria-label="Record a voice note" title="Record a voice note">${ic.mic}</button><span class="sp"></span><button type="button" class="btn sm ghost" data-act="pop-close">Cancel</button><button type="button" class="btn sm p" data-act="pop-add">Add note</button></div>
</div>
</div>`;

const notesPane = () => `
<div class="np" role="dialog" aria-label="Notes on this page">
 <div class="np-h">Notes <span class="c npc">0 to send</span><span style="flex:1"></span><span class="prop" title="Proposed, needs your OK: keyboard shortcut">C to pin</span><button type="button" class="ib" style="width:24px;height:24px" data-act="notes" aria-label="Close notes">${ic.x}</button></div>
 <div class="np-l">
  <div class="sentline" role="status"><span class="ck">${ic.check}</span><span>Sent to <b>@product-designer</b> · task #212 · 10:42. It will come back as v4 of this page.</span></div>
  <div class="np-sec">Your notes</div>
  <div class="np-mine"></div>
  <div class="np-sec">Asked for feedback <span class="new">New</span></div>
  <div class="np-asks"></div>
  <div class="np-sec np-oldh" style="display:none">Earlier notes <span class="prop">Proposed</span><button type="button" data-act="toggle-old">Hide</button></div>
  <div class="np-old"></div>
 </div>
</div>`;

const composer = (to, ph) => `
<div class="cmp">
 <div class="to"><span>To <b style="color:var(--tx2);font-weight:550">${to}</b>, as one message</span><span class="sp"></span><span class="fbk muted small">Pinned notes go with it</span></div>
 <form data-act="noop" onsubmit="return false"><textarea aria-label="Feedback on the whole page" placeholder="${ph}"></textarea>
 <button type="button" class="ib" data-act="mic-global" aria-label="Dictate" title="Dictate (voice)">${ic.mic}</button>
 <button type="button" class="btn p sendbtn" data-act="send">Send</button></form>
 <p class="note" role="status" hidden></p>
</div>`;

const viewer = ({ title, sub, to }) => `
<div class="sh-head">
 <div class="sh-tools"><button type="button" class="ib" data-act="panel-expand" aria-label="Expand" title="Expand"><span class="side-only">${ic.expand}</span><span class="ex-only">${ic.collapse}</span></button><button type="button" class="ib" data-act="panel-close" aria-label="Close" title="Close">${ic.x}</button></div>
 <span class="pill you"><i></i>Page<span class="new" style="margin-left:2px">New</span></span>
 <h2 class="sh-title">${title}</h2>
 <div class="sh-sub">${sub}</div>
</div>
<div class="sh-body"><div class="pv">
 <div class="pv-bar">
  <button type="button" class="btn sm" data-act="menu" data-menu=".m-ver" aria-haspopup="menu">${ic.hist}<span class="verlabel">v3</span></button>
  <div class="menu m-ver" role="menu" style="left:16px">
   <button type="button" class="mi" role="menuitem" data-act="ver" data-v="v3" aria-current="true"><span>v3 · latest</span><small>25 min ago</small></button>
   <button type="button" class="mi" role="menuitem" data-act="ver" data-v="v2"><span>v2</span><small>2 h ago · 3 notes</small></button>
   <button type="button" class="mi" role="menuitem" data-act="ver" data-v="v1"><span>v1</span><small>yesterday</small></button>
  </div>
  <button type="button" class="btn sm fbtoggle" data-act="fb" aria-pressed="false">${ic.pin}Comment<span class="new" style="margin-left:2px">New</span></button>
  <button type="button" class="btn sm notesbtn" data-act="notes" aria-expanded="false">Notes <span class="cnum z">0</span><span class="new" style="margin-left:2px">New</span></button>
  ${notesPane()}
  <span class="sp"></span>
  <span class="pill ok sharedchip"><i></i>Shared · 24 h left</span>
  <button type="button" class="btn sm" data-act="share">${ic.share}Share link</button>
  <div class="menu share-pop" role="dialog" aria-label="Share link">
   <div class="sh-st sh-creating"><h4>Creating the link…</h4><p>Copying v3 to a public address.</p><div class="spin"></div></div>
   <div class="sh-st sh-shared"><h4>Anyone with this link can open the page</h4><p>It is a copy of v3. Later versions don't change it, and your notes are not in it.</p>
    <div class="urlrow"><input readonly value="https://0123abc.boxes.mantaui.com/pages/envie-onboarding-v3" aria-label="Public link"><button type="button" class="btn sm" data-act="copy">${ic.copy}Copy</button></div>
    <p class="small" style="margin:10px 0 0">Copied. Expires in 24 hours. <button type="button" class="btn sm ghost" style="color:var(--danger);padding:0 4px;min-height:0" data-act="unshare">Stop sharing</button></p></div>
   <div class="sh-st sh-failed"><h4 style="color:var(--danger)">Couldn't make a public link</h4><p>This box has no public address (it is only on your tailnet), so a link wouldn't open for anyone else. The page is still here in Manta.</p><button type="button" class="btn sm" data-act="share-close">OK</button></div>
  </div>
 </div>
 <div class="oldv" role="status"><span>You're looking at <b class="verlabel">v2</b>. Notes go to the latest version.</span><span style="flex:1"></span><button type="button" class="btn sm" data-act="latest">Back to v3</button></div>
 <div class="pv-cols"><div class="pv-main">
  <div class="pv-scroll">
   <div class="pv-ph ld" role="status"><div><div class="spin"></div><p>Opening the page…</p></div></div>
   <div class="pv-ph er" role="alert"><div><p style="color:var(--tx1);font-weight:550;margin:0 0 4px">The page didn't load</p><p style="margin:0 0 10px">The box didn't answer. Nothing is lost; try again.</p><button type="button" class="btn sm" data-act="retry">Retry</button></div></div>
   ${genPage()}
   <div class="pv-meta fbk"><span class="sp"></span><span>Click a dashed spot, or anywhere, to leave a note</span></div>
  </div>
  ${composer(to, "Feedback on the whole page…")}
 </div></div>
</div></div>`;

// ---------------------------------------------------------------- feedback behaviour (shared by mockups 1, 4, 5)
const FEEDBACK_JS = `
const ASKS={1:{t:'Headline',q:'Does this headline say what Envie does?'},2:{t:'The five steps',q:'Are these the right five steps, in this order?'},3:{t:'Connect your bank',q:'Is “Connect your bank” the right first action?'},4:{t:'Free pin · near “Skip for now”',q:null}};
function st(w){return w._fb||(w._fb={notes:{},voice:{},sent:false,ver:'v3'})}
function placePop(w,pin){const pop=$('.pop',w);const wrap=$('.gp-wrap',w);const n=pin.dataset.pin;const a=ASKS[n];
  $('.n',pop).textContent=n;$('.pt',pop).textContent=a.t;$('.askq',pop).style.display=a.q?'':'none';if(a.q)$('.aq',pop).textContent=a.q;
  $('textarea',pop).value=st(w).notes[n]||'';pop.classList.remove('recording');
  const x=Math.min(parseFloat(pin.style.left)+32,wrap.clientWidth-312),y=Math.max(8,parseFloat(pin.style.top)-10);pop.style.left=x+'px';pop.style.top=y+'px';pop.dataset.pin=n;pop.classList.add('on');$('textarea',pop).focus({preventScroll:true});}
function positionMarks(w){const wrap=$('.gp-wrap',w);if(!wrap||!wrap.offsetWidth)return;const r=wrap.getBoundingClientRect();
  [['headline',1],['steps',2],['cta',3]].forEach(([id,n])=>{const el=$('[data-fbid="'+id+'"]',wrap),p=$('.mk[data-pin="'+n+'"]',wrap);if(!el||!p)return;const e=el.getBoundingClientRect();p.style.left=Math.max(4,e.left-r.left-30)+'px';p.style.top=(e.top-r.top-6)+'px'});
  const sk=$('[data-free="skip"]',wrap),p4=$('.mk[data-pin="4"]',wrap);if(sk&&p4&&!p4.dataset.moved){const e=sk.getBoundingClientRect();if(e.width){p4.style.left=(e.right-r.left-6)+'px';p4.style.top=(e.top-r.top-22)+'px'}}}
function render(w){positionMarks(w);const s=st(w);const mine=$('.np-mine',w),asks=$('.np-asks',w),old=$('.np-old',w);if(!mine)return;
  const vbars='<span class="bars">'+[6,10,14,8,12,5,11,9,13,7].map(h=>'<i style="height:'+h+'px"></i>').join('')+'</span>';
  const item=(n,cls,w2,tx)=>'<div class="ni" data-act="goto" data-n="'+n+'"><span class="n '+cls+'">'+n+'</span><div><div class="w">'+w2+'</div>'+tx+'</div><span></span></div>';
  let h='',k='',o='';const notes=Object.keys(s.notes).filter(n=>s.notes[n]||s.voice[n]);
  if(w.dataset.fbstep==='resolved'){
    o=item(1,'res','Headline · v3 → changed in v4','<div class="tx">Too generic, say what we do: getting paid.</div>')+item(3,'res','Connect your bank · kept','<div class="tx">Fine, but is bank first the right order?</div>')+item(4,'np2','Not placed: “Skip for now” is gone in v4 <span class="prop">Proposed</span>','<div class="tx">Make skipping less prominent.</div><button type="button" class="btn sm" style="margin-top:6px" data-act="mock" data-msg="Mock: you would click the new spot to re-attach this note">Attach to a spot</button>');
    $('.np-oldh',w).style.display='';h='<p class="np-empty">No new notes yet. Click a spot on v4 to add one.</p>';
  } else {
    $('.np-oldh',w).style.display='none';
    notes.forEach(n=>{const a=ASKS[n];h+=item(n,s.sent?'sent':'',a.t+(s.sent?' · sent':''),(s.notes[n]?'<div class="tx">'+esc(s.notes[n])+'</div>':'')+(s.voice[n]?'<span class="vn"><span class="pl">'+${JSON.stringify(ic.play)}+'</span>'+vbars+'0:07 · voice note</span>':''))});
    if(!notes.length)h='<p class="np-empty">No notes yet. Click a dashed spot, or anywhere on the page.</p>';
  }
  [1,2,3].filter(n=>!notes.includes(String(n))&&!(w.dataset.fbstep==='resolved'&&n!==2)).forEach(n=>{k+=item(n,'ask','Waiting for your note','<div class="tx q">'+ASKS[n].q+'</div>')});
  if(!k)k='<p class="np-empty">Every spot has a note.</p>';
  mine.innerHTML=h;asks.innerHTML=k;old.innerHTML=o;
  const c=notes.length+(($('.cmp textarea',w)||{}).value?1:0);
  $('.npc',w).textContent=s.sent?'sent':c+' to send';
  $$('.notesbtn .cnum',w).forEach(x=>{x.textContent=notes.length;x.classList.toggle('z',!notes.length)});
  $$('.mk[data-pin]',w).forEach(p=>{const n=p.dataset.pin;p.classList.toggle('ask',!(s.notes[n]||s.voice[n]));p.classList.toggle('sent',!!s.sent&&!!(s.notes[n]||s.voice[n]));p.classList.toggle('res',w.dataset.fbstep==='resolved'&&(n==='1'||n==='3'));if(n==='4')p.style.display=(s.notes[4]||s.voice[4]||w.dataset.fbstep==='popover'||w.dataset.fbstep==='recording')&&w.dataset.fbstep!=='resolved'?'':'none';});
  const sb=$('.sendbtn',w);if(sb){sb.textContent=s.sent?'Sent':(notes.length?'Send '+(notes.length+(($('.cmp textarea',w)||{}).value?1:0))+' notes':'Send');sb.disabled=!!s.sent}
  $('.sentline',w).style.display=s.sent&&w.dataset.fbstep!=='resolved'?'flex':'none';
}
function esc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
Object.assign(window.ACTS,{
  'fb':(w)=>setK('fb',w.dataset.fb==='on'?'off':'on'),
  'notes':(w)=>setK('notes',w.dataset.notes==='open'?'closed':'open'),
  'pin':(w,a,e)=>{e.stopPropagation();if(w.dataset.fb!=='on')return;placePop(w,a)},
  'free-pin':(w,a,e)=>{if(w.dataset.fb!=='on')return;if(e.target.closest('.mk,.pop'))return;
    const spot=e.target.closest('[data-fbid]');if(spot){const n={headline:1,steps:2,cta:3}[spot.dataset.fbid];placePop(w,$('.mk[data-pin="'+n+'"]',w));return}
    const wrap=$('.gp-wrap',w),r=wrap.getBoundingClientRect(),p=$('.mk[data-pin="4"]',w);p.style.left=(e.clientX-r.left-4)+'px';p.style.top=(e.clientY-r.top-24)+'px';p.dataset.moved='1';p.style.display='';placePop(w,p)},
  'pop-close':(w)=>{const pop=$('.pop',w);if(pop.dataset.pin==='4'&&!st(w).notes[4]&&!st(w).voice[4])$('.mk[data-pin="4"]',w).style.display='none';pop.classList.remove('on')},
  'pop-add':(w)=>{const pop=$('.pop',w),n=pop.dataset.pin,v=$('textarea',pop).value.trim();if(!v&&!st(w).voice[n]){$('textarea',pop).focus();return}st(w).notes[n]=v;st(w).sent=false;pop.classList.remove('on');render(w)},
  'rec':(w)=>$('.pop',w).classList.add('recording'),
  'rec-stop':(w)=>{const pop=$('.pop',w),n=pop.dataset.pin;pop.classList.remove('recording');st(w).voice[n]=true;$('textarea',pop).value=$('textarea',pop).value||'Feels like a generic welcome. I want it to say we get people paid.';},
  'goto':(w,a)=>{setK('notes','closed');const p=$('.mk[data-pin="'+a.dataset.n+'"]',w);if(p&&p.style.display!=='none'){p.scrollIntoView({block:'center',behavior:'smooth'});placePop(w,p)}},
  'send':(w)=>{const s=st(w);const n=Object.keys(s.notes).length;const ta=$('.cmp textarea',w);const note=$('.cmp .note',w);
    if(!n&&!ta.value.trim()){note.hidden=false;note.className='note err';note.textContent='Write something, or pin a note on the page, first.';ta.focus();return}
    s.sent=true;note.hidden=false;note.className='note';note.textContent='Sent to @product-designer (task #212) with '+n+' pinned note'+(n===1?'':'s')+'. It starts a new round.';ta.value='';render(w)},
  'mic-global':(w,a)=>{const ta=$('.cmp textarea',w);ta.value='Overall: closer, but it still reads like a form. Warmer copy please.';render(w);toast(w,'Mock: dictated with the app’s voice input (as in every composer)')},
  'extlink':(w,a,e)=>{e.stopPropagation();toast(w,'Opens envie.example/help in your browser, not in Manta')},
  'toggle-old':(w,a)=>{const on=w.dataset.hideold==='on';setK('hideold',on?'off':'on');a.textContent=on?'Hide':'Show'},
});
const _on=window.ON_SET;window.ON_SET=(w,k,v)=>{_on&&_on(w,k,v);
  if(k==='panel'||k==='entry'||k==='pstate')requestAnimationFrame(()=>render(w));
  if(k==='notes'){$$('.notesbtn',w).forEach(b=>b.setAttribute('aria-expanded',v==='open'));const b=$('.notesbtn',w);if(b)w.style.setProperty('--npl',Math.min(b.offsetLeft,b.parentElement.clientWidth-352)+'px')}
  if(k==='fb'){const b=$('.fbtoggle',w);if(b)b.setAttribute('aria-pressed',v==='on');if(v!=='on')$$('.pop',w).forEach(p=>p.classList.remove('on'));}
  if(k==='fbstep'){const s=st(w);s.notes={};s.voice={};s.sent=false;w.dataset.ver='v3';$$('.pop',w).forEach(p=>p.classList.remove('on','recording'));
    if(v!=='marked'){s.notes[1]='Too generic, say what we do: getting paid.';s.notes[3]='Fine, but is bank first the right order?';}
    if(v==='sent'){s.notes[4]='Make skipping less prominent.';s.voice[1]=true;s.sent=true}
    if(v==='ready'){s.notes[4]='Make skipping less prominent.';s.voice[1]=true}
    w.dataset.notes=(v==='ready'||v==='sent'||v==='resolved')?'open':'closed';$$('.notesbtn',w).forEach(b=>{b.setAttribute('aria-expanded',w.dataset.notes==='open');requestAnimationFrame(()=>w.style.setProperty('--npl',Math.min(b.offsetLeft,b.parentElement.clientWidth-352)+'px'))});
    if(v==='resolved'){s.notes={};s.voice={};w.dataset.ver='v4';$$('.subver',w).forEach(x=>x.textContent='v4 · replaces v3 · 4 min ago');$$('.verlabel',w).forEach(x=>x.textContent='v4')}else{$$('.verlabel',w).forEach(x=>x.textContent='v3');$$('.subver',w).forEach(x=>x.textContent='v3 · 25 min ago')}
    requestAnimationFrame(()=>{render(w);if(v==='popover'||v==='recording'){const p=$('.mk[data-pin="4"]',w);p.style.display='';positionMarks(w);const sc=$('.pv-scroll',w);sc.scrollTop=Math.max(0,parseFloat(p.style.top)-160);placePop(w,p);if(v==='recording')$('.pop',w).classList.add('recording')}});
  }
  if(k==='share'){const m=$('.share-pop',w);if(!m)return;m.classList.toggle('on',v==='creating'||v==='shared'||v==='failed');$$('.sh-st',m).forEach(x=>x.style.display=x.classList.contains('sh-'+v)?'':'none')}
};
Object.assign(window.ACTS,{
  'share':(w)=>{if(w.dataset.share==='shared'||w.dataset.share==='closed'){setK('share','shared');return}setK('share','creating');setTimeout(()=>setK('share',w.dataset.sharefail==='on'?'failed':'shared'),900)},
  'copy':(w)=>toast(w,'Link copied'),
  'unshare':(w)=>{setK('share','none');toast(w,'Stopped sharing. The link no longer opens.')},
  'share-close':(w)=>setK('share','none'),
});
document.addEventListener('DOMContentLoaded',()=>$$('.win').forEach(w=>{render(w);w.addEventListener('input',e=>{if(e.target.matches('.cmp textarea'))render(w)});w.addEventListener('click',e=>{if(!e.target.closest('.share-pop,[data-act=share]')&&w.dataset.share==='shared')setK('share','closed')},true)}));
`;

// ---------------------------------------------------------------- page shell
function pageHtml({ file, title, sub, whatChanges, controls, init, template, notes, extraJs = "", feedback = false }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · HTML artifacts proposal</title>
<style>${CSS}</style></head><body>
<header class="doc"><p class="ver"><b>${VERSION}</b> · mockup only, no product code. Window 1120 × 720, the approved chrome (D: B’s colours, A’s layout), light and dark.</p>
<p class="sub"><a href="index.html">← All mockups</a> · <a href="../../2026-12-20-html-artifacts-proposal.md">Proposal</a></p>
<h1>${title}</h1><p class="sub">${sub}</p>
<div class="legend"><span><span class="new">New</span> a concept the product doesn't have, that you asked for</span><span><span class="prop">Proposed</span> my addition: needs your OK</span></div>
<h2>What it shows</h2>${whatChanges}
</header>
<div class="ctl" role="toolbar" aria-label="Mockup controls"><b>Mock controls</b>${controls}</div>
<div class="wins"><figure class="frame"><figcaption>Light</figcaption><div class="slot" data-theme="light"></div></figure><figure class="frame"><figcaption>Dark</figcaption><div class="slot" data-theme="dark"></div></figure></div>
${notes ? `<section class="notes">${notes}</section>` : ""}
<template id="win">${template}</template>
<script>window.INIT=${JSON.stringify(init)};${JS}${feedback ? FEEDBACK_JS : ""}${extraJs}</script>
</body></html>`;
}
const g = (label, k, vals) => `<span class="g"><span>${label}</span>${vals.map(([v, t]) => `<button type="button" data-k="${k}" data-v="${v}">${t}</button>`).join("")}</span>`;

// ================================================================ 1. page in side panel / expanded
const envieArtifacts = `
<div class="page"><h1>Envie</h1><p class="lede">Everything agents made for Envie, newest first.</p>
<div class="chips"><button class="chip" type="button" aria-pressed="true" data-act="mock">All <span>14</span></button><button class="chip" type="button" data-act="mock">Text <span>2</span></button><button class="chip" type="button" data-act="mock">Links <span>3</span></button><button class="chip" type="button" data-act="mock">Files <span>4</span></button><button class="chip" type="button" data-act="mock">Reports <span>3</span></button><button class="chip" type="button" data-act="mock">Pages <span>2</span></button><span class="new">New</span></div>
<div class="card">
<div class="arow hl"><div class="akind">${ic.pageI}</div><div style="min-width:0"><div class="atitle" data-act="panel-open">Onboarding checklist: mockup</div><div class="am"><span class="tag">Page</span>v3 · from @product-designer · 25 min ago · replaces v2</div></div><button type="button" class="btn p" style="width:96px;justify-content:center" data-act="panel-open">Open</button></div>
<div class="arow"><div class="akind">${ic.pageI}</div><div style="min-width:0"><div class="atitle" data-act="panel-open">Pricing page: three layouts</div><div class="am"><span class="tag">Page</span>v1 · from @product-designer · yesterday</div></div><button type="button" class="btn" style="width:96px;justify-content:center" data-act="panel-open">Open</button></div>
<div class="arow"><div class="akind">${ic.doc}</div><div style="min-width:0"><div class="atitle" data-act="mock">Onboarding checklist: spec and acceptance criteria</div><div class="am"><span class="tag">Report</span>from @product-manager · 2 h ago</div></div><button type="button" class="btn" style="width:96px;justify-content:center" data-act="mock">Read</button></div>
<div class="arow"><div class="akind">${ic.link}</div><div style="min-width:0"><div class="atitle" data-act="mock">Pricing page preview</div><div class="am"><span class="tag">Link</span>serve_page · from @dev · 3 days ago</div></div><button type="button" class="btn" style="width:96px;justify-content:center" data-act="mock">Open</button></div>
<div class="arow"><div class="akind">${ic.file}</div><div style="min-width:0"><div class="atitle" data-act="mock">invoices-2026-11.csv</div><div class="am"><span class="tag">File</span>from @data-analyst · 4 days ago</div></div><button type="button" class="btn" style="width:96px;justify-content:center" data-act="mock">Download</button></div>
</div></div>`;
const homeReady = `
<div class="page"><h1>Good afternoon</h1><ul class="lede" style="padding-left:20px"><li>8 tasks are running across 4 projects.</li><li>2 things are ready for you.</li></ul>
<section class="sec"><h2>Ready for you</h2><div class="card">
<div class="arow hl"><div class="akind">${ic.pageI}</div><div style="min-width:0"><div class="atitle" data-act="panel-open">Onboarding checklist: mockup</div><div class="am"><span class="tag">Page</span>Envie · from @product-designer · 25 min ago</div></div><button type="button" class="btn p" style="width:96px;justify-content:center" data-act="panel-open">Open</button></div>
<div class="arow"><div class="akind">${ic.doc}</div><div style="min-width:0"><div class="atitle" data-act="mock">Weekly tenant-reply quality report</div><div class="am"><span class="tag">Report</span>Leasebot · from a schedule · 1 h ago</div></div><button type="button" class="btn" style="width:96px;justify-content:center" data-act="mock">Read</button></div>
</div></section></div>`;
const chatEntry = `
<div class="page"><div class="card" style="padding:16px 18px;margin-top:8px">
<p style="margin:0 0 10px;color:var(--tx2)"><b style="color:var(--tx1)">@product-designer</b> · 10:17</p>
<p style="margin:0 0 12px">Here is v3 of the onboarding checklist. I marked three spots where I need your call: the headline, the order of the steps, and the first action.</p>
<div class="arow" style="border:1px solid var(--line);border-radius:10px"><div class="akind">${ic.pageI}</div><div style="min-width:0"><div class="atitle" data-act="panel-open">Onboarding checklist: mockup</div><div class="am"><span class="tag">Page</span>v3 · 3 spots for your feedback</div></div><button type="button" class="btn p" style="width:96px;justify-content:center" data-act="panel-open">Open</button></div>
<p class="small muted" style="margin:10px 0 0">Today's chat artifact card (<code>ChatArtifactCard</code>), with Open going to the panel instead of a browser.</p>
</div></div>`;

const tpl1 = `<div class="win" data-panel="expanded" data-pstate="ready" data-fb="off" data-share="none">
<div class="tl" aria-hidden="true"><i></i><i></i><i></i></div>${sidebar("envie")}
<main class="main"><div class="stage">
 <div class="entry e-art">${projectTop("Envie", "Artifacts")}<div class="screen">${envieArtifacts}</div></div>
 <div class="entry e-home" hidden><div class="top"><b>Home</b></div><div class="screen">${homeReady}</div></div>
 <div class="entry e-chat" hidden>${projectTop("Envie", "Conversation")}<div class="screen">${chatEntry}</div></div>
</div></main>
<div class="scrim" data-act="panel-close"></div>
<section class="sheet" role="dialog" aria-label="Onboarding checklist: mockup">${viewer({ title: "Onboarding checklist: mockup", sub: '<span class="subver">v3 · 25 min ago</span> · from @product-designer · task #212', to: "@product-designer · task #212" })}</section>
<div class="toast" role="status"></div></div>`;

const m1 = pageHtml({
  file: "page-panel.html",
  title: "1 · A page opens inside Manta",
  sub: "An agent delivers an HTML page; Open shows it fully expanded over the main section (the expand control @dev is building now). Collapse shrinks it to the side panel.",
  whatChanges: `<ul>
<li><b>Entry points</b> are the ones the product already has: an Artifacts row, a Ready for you row, the chat's artifact card. Their Open now opens the panel, not a browser.</li>
<li><b>A page opens fully expanded</b>, over the whole main section: today's side panel (<code>Sheet</code>) in its expanded state. Its Collapse control can still shrink it to the side panel, which Manta remembers for the session as it does for other panels. Under its head: the version picker (approved), <b>Comment</b> (pins, see mockup 4), <b>Share link</b> (mockup 5).</li>
<li><b>The page</b> runs in a locked frame: its own colours (it stays light in a dark app), no network, links open in your browser. The lock is enforced, not labelled: no “sandboxed” line under the page.</li>
<li><b>Global feedback</b>: the composer docked at the bottom sends to the agent or task that made the page, like the composer under a routine report.</li>
<li>A page is not held to the 44 rem reading measure the expanded panel uses for text: it gets the full width.</li></ul>`,
  controls: g("Opened from", "entry", [["art", "Artifacts"], ["home", "Ready for you"], ["chat", "Chat card"]]) + g("Panel", "panel", [["closed", "Closed"], ["expanded", "Opens expanded"], ["side", "Collapsed to the side"]]) + g("Page", "pstate", [["ready", "Ready"], ["loading", "Loading"], ["error", "Didn't load"], ["old", "Older version"]]),
  init: { entry: "art", panel: "expanded", pstate: "ready" },
  template: tpl1,
  feedback: true,
  extraJs: `const __o=window.ON_SET;window.ON_SET=(w,k,v)=>{__o&&__o(w,k,v);if(k==='entry'){$$('.entry',w).forEach(e=>e.hidden=!e.classList.contains('e-'+v))}if(k==='pstate'&&v==='old')$$('.verlabel',w).forEach(x=>x.textContent='v2');if(k==='pstate'&&v!=='old')$$('.verlabel',w).forEach(x=>x.textContent='v3')};`,
  notes: `<table>
<tr><th>States</th><td>Ready · Loading (a spinner in the frame's place, nothing jumps) · Didn't load (says so, Retry, nothing lost) · Older version (a band: “You're looking at v2 · Back to v3”; notes always go to the latest). A page whose agent is gone still opens: it is a stored file.</td></tr>
<tr><th>Keyboard</th><td>The panel is today's native modal <code>&lt;dialog&gt;</code>: Esc closes, focus starts on the title and returns to the row. Tab order: Expand, Close, version, Comment, Share, the page, the composer.</td></tr>
<tr><th>What a page can't do</th><td>Open any address, reach the network, read the box token or the app, open a window, or navigate away. A link click is handed to the system browser.</td></tr></table>`,
});

// ================================================================ 2. routine report with embedded funnel
const funnel = `<div class="fun"><div class="ft"><b>Signup funnel</b><span>14 – 20 Dec · 41 people, internal accounts left out</span></div>
${[["Signed up", 41, 100, ""], ["Connected GitHub", 33, 80, ""], ["Created a project", 21, 51, ""], ["Opened a session", 17, 41, ""], ["Working preview", 6, 15, "drop"], ["First edit", 4, 10, ""]].map(([l, n, p, d]) => `<div class="row"><span class="lab">${l}</span><span><span class="bar ${d}" style="display:block;width:${p}%"></span></span><span class="val">${n}<small>${p}%</small></span></div>`).join("")}
<div class="tall" style="margin:14px 0 4px"><div class="ft" style="margin:0 0 6px"><b style="font-size:13px">Working preview, by source</b><span>matured cohort</span></div>${[["Claude Code (MCP)", 9, 33], ["Cursor (MCP)", 7, 29], ["Web editor", 12, 17], ["Unset", 13, 8]].map(([l, n, p]) => `<div class="row"><span class="lab">${l}</span><span><span class="bar" style="display:block;width:${p * 2}%"></span></span><span class="val">${n}<small>${p}%</small></span></div>`).join("")}</div><div class="key"><span><i></i>people at each step</span><span><i class="d"></i>biggest drop (session → preview, −65 %)</span></div></div>`;
const tpl2 = `<div class="win" data-panel="closed" data-embed="ready">
<div class="tl" aria-hidden="true"><i></i><i></i><i></i></div>${sidebar("schedules")}
<main class="main"><div class="stage">
<div class="top"><button type="button" class="tb" data-act="mock">${ic.back}Home</button><span>Schedules</span><span>/</span><span>Ronda pulse</span><span>/</span><b>Run #42</b><span style="flex:1"></span><button type="button" class="tb" data-act="mock">Previous</button><button type="button" class="tb" data-act="mock">Next</button><button type="button" class="btn sm" data-act="mock">${ic.chat}See transcript</button></div>
<div class="screen"><div class="page" style="padding-bottom:140px">
<div class="rp-head"><span class="logo ok" style="width:22px;height:15px"></span><h1 style="font-size:24px">Ronda pulse</h1><span class="sp"></span><span class="sw"><i></i>Active</span><button type="button" class="btn sm" data-act="mock">Change it…</button><button type="button" class="btn sm" data-act="mock">Run now</button></div>
<p class="muted small" style="margin:0">Weekdays at 9:00 · Ronda · tells you when it finds something</p>
<div class="card rc"><span class="pill you"><i></i>Report</span>
<h3>41 signups, 6 working previews: most people stop between session and preview</h3>
<div class="runl">Scheduled · today 09:00 · 6 min · 182k tokens · told you</div>
<p class="sum">Signups are steady, but only 6 of 17 people who opened a session got a working preview. Two bootstrap errors account for 8 of the 11 failures.</p>
<div class="emb capme"><div class="emb-h">${ic.pageI}<b>Signup funnel · 14 – 20 Dec</b><span class="muted small">numbers as of 09:02</span><span class="new">New</span><span class="sp"></span><button type="button" class="ib" data-act="panel-open" aria-label="Open over the page" title="Open over the page">${ic.expand}</button></div>
<div class="emb-ph ld" role="status"><div><div class="spin"></div><p>Drawing the funnel…</p></div></div>
<div class="emb-ph er" role="alert"><div><p style="margin:0 0 8px;color:var(--tx1)">The funnel page didn't load. The report above and below is complete.</p><button type="button" class="btn sm" data-act="embed-retry">Retry</button></div></div>
<div class="emb-b">${funnel}<div class="hx-more"><button type="button" class="btn sm" data-act="show-all">Show all</button></div><div class="less"><button type="button" class="btn sm ghost" data-act="show-less">Show less</button></div></div>
</div>
<div class="md">
<h4>Users who did something</h4><ul><li>A new user on a trading-bot project: 12 edits through MCP, last one at 10:25 · new</li><li>A returning user on a portfolio site: preview worked, 3 edits in the editor · returning</li></ul>
<h4>Bugs</h4><ol><li>Monorepo with the app in a subfolder isn't detected: 5 users, 5 projects · bootstrap gap · RON-88</li><li>Preview times out after 90 s on large installs: 3 users · ours · none</li></ol>
<h4>Proposed improvements</h4><ol><li>Detect the app folder in monorepos (unblocks 5 of 11 failures) · M</li><li>Raise the install timeout and say what is happening · S</li></ol></div>
<div class="probs"><div class="prob"><span class="pill bad"><i></i>New</span>Monorepo subfolder not detected (5 projects)</div><div class="prob"><span class="pill wait"><i></i>Still open</span>Preview install timeout</div></div>
</div></div></div>
<div class="dock"><form onsubmit="return false"><input aria-label="Reply about this report" placeholder="Reply about this report… it goes to Ronda's chat"><button type="button" class="ib" data-act="mock" data-msg="Mock: voice dictation, as today" aria-label="Dictate">${ic.mic}</button><button type="button" class="btn p" data-act="mock" data-msg="Mock: sent to Ronda's chat with the report, as today">Send</button></form></div>
</div></main>
<div class="scrim" data-act="panel-close"></div>
<section class="sheet" role="dialog" aria-label="Signup funnel"><div class="sh-head"><div class="sh-tools"><button type="button" class="ib" data-act="panel-close" aria-label="Close">${ic.x}</button></div><span class="pill you"><i></i>Page</span><h2 class="sh-title">Signup funnel · 14 – 20 Dec</h2><div class="sh-sub">Ronda pulse · run #42 · numbers as of 09:02</div></div>
<div class="sh-body"><div class="pv-scroll"><div class="gp-wrap">${funnel}</div></div></div></section>
<div class="toast" role="status"></div></div>`;
const m2 = pageHtml({
  file: "report-funnel.html",
  title: "2 · A routine report with its chart",
  sub: "The Ronda pulse draws its conversion funnel as a page in the same run; the report shows it in place, between the summary and the text.",
  whatChanges: `<ul>
<li><b>Same report page as today</b> (<code>RoutineReportPage</code>): top bar, schedule controls, the card, the problems, the docked composer with voice.</li>
<li><b>The run's page sits in the card</b>, after the summary. Its header has the title, <b>“numbers as of 09:02”</b> and ⤢. No row under it. Its height follows the page (no inner scrollbar, up to a cap).</li>
<li><b>Show all</b> (past the cap) expands it <b>in place</b>: the card grows, the report scrolls on. <b>⤢</b> opens it <b>over the whole main section</b> directly, never in the small side panel; × returns to the report.</li>
<li><b>It is the inline HTML component</b>, not a chart component: any page (a chart, a table, a small mockup) shows this way. The same component shows HTML snippets in a chat (mockup 6).</li>
<li><b>The data is in the page</b>: the run's own read-only query result, written into the HTML when it is made. The page fetches nothing (it can't), so the chart is a snapshot of that run, and old runs keep their own numbers.</li>
<li><b>A failed page never hides the report</b>: the text is complete without it.</li></ul>`,
  controls: g("Embedded page", "embed", [["ready", "Ready"], ["loading", "Loading"], ["error", "Didn't load"], ["none", "Run made no page (today)"]]) + g("Height", "cap", [["off", "Fits"], ["on", "Over the cap"], ["all", "Show all (in place)"]]) + g("⤢", "panel", [["closed", "Closed"], ["expanded", "Open over the page"]]),
  init: { embed: "ready", cap: "off", panel: "closed" },
  template: tpl2,
  extraJs: `Object.assign(window.ACTS,{'embed-retry':(w)=>{setK('embed','loading');setTimeout(()=>setK('embed','ready'),900)}});`,
  notes: `<table><tr><th>How the routine includes it</th><td>In its run, the agent makes the HTML (numbers inline, chart drawn with inline SVG or CSS, no library) and delivers it as a page. The box ties a page delivered in a run to that run's report; <code>routine_report</code> does not change.</td></tr>
<tr><th>Where the numbers come from</th><td>The pulse's own read-only collection step (today the skill's script prints a FUNNEL section). The agent copies those numbers into the page and the box shows when the run collected them (“numbers as of 09:02”). Nothing in the page can query anything.</td></tr>
<tr><th>Ready for you</th><td>Unchanged: one Ready row per routine (the report). The page is part of the report, not a second row.</td></tr></table>`,
});

// ================================================================ 3. research artifact
const research = `
<div class="rr-load" role="status"><div class="spin"></div><p>Opening the report…</p></div>
<div class="rr rr-body">
<h4 style="margin-top:0">The question</h4><p class="ans" style="font-size:14px;color:var(--tx2)">How should Manta show HTML that agents generate, inside the desktop app, without it being a browser?</p>
<h4>Answer</h4><p class="ans">Load each page in an <b>iframe sandboxed with scripts only</b> (no same-origin), served by the box with a policy that blocks all network. This is what the app's chat widgets already do, and how Claude's and Open WebUI's artifacts isolate generated pages.</p>
<h4>Findings <span class="muted" style="font-weight:500">· 4</span></h4>
<div class="fd"><p class="cl">Claude runs each artifact in a sandboxed iframe on its own origin, with a strict CSP.</p><blockquote>“We use iFrame sandboxes with full-site process isolation… We also use strict Content Security Policies (CSPs) to enforce limited and controlled network access.”</blockquote><div class="src">The Pragmatic Engineer · Aug 2024 · <a href="#" data-act="mock" data-msg="Opens in your browser">newsletter.pragmaticengineer.com ${ic.ext}</a></div></div>
<div class="fd"><p class="cl">Open WebUI recommends blocking all outbound requests from previews.</p><blockquote>“…blocking all fetch/XMLHttpRequest/WebSocket traffic, useful when you do not want a model to be able to exfiltrate session data through a generated preview.”</blockquote><div class="src">Open WebUI docs · 2026 · <a href="#" data-act="mock" data-msg="Opens in your browser">docs.openwebui.com ${ic.ext}</a></div></div>
<div class="fd"><p class="cl">Electron's guide: limit navigation and new windows for anything showing untrusted content.</p><blockquote>“If your app has no need for navigation, you can call event.preventDefault() in a will-navigate handler.”</blockquote><div class="src">Electron docs · Security · <a href="#" data-act="mock" data-msg="Opens in your browser">electronjs.org ${ic.ext}</a></div></div>
<div class="fd"><p class="cl">Never combine allow-scripts with allow-same-origin.</p><blockquote>“with it on, script inside a preview is same-origin with the application and can reach your session.”</blockquote><div class="src">Open WebUI docs · 2026</div></div>
<h4>Research library <span class="new">New link</span></h4>
<div class="lib"><span class="ico">${ic.book}</span><div><div class="t">Rendering generated HTML safely in Electron</div><div class="m"><span class="state-fresh pill ok" style="padding:0 8px"><i></i>Fresh</span><span class="state-st pill wait" style="padding:0 8px"><i></i>Stale since 2 days</span><span class="state-thin pill wait" style="padding:0 8px"><i></i>Thin: 2 sources</span> · 6 sources · saved 2 h ago by @tech-lead · used by @dev</div></div><button type="button" class="btn sm" data-act="mock" data-msg="Mock: opens the entry on @tech-lead's Research tab (exists today)">Open entry</button></div>
<h4>Sources <span class="muted" style="font-weight:500">· 6 public, 1 private (not listed)</span></h4>
<ol class="srcs"><li>The Pragmatic Engineer: How Anthropic built Artifacts</li><li>Open WebUI docs: Code execution and artifacts; Hardening</li><li>Electron docs: Security</li><li>Pluto Security: Inside Claude Artifacts</li><li>LibreChat docs: Artifacts</li><li>nma.sh: How Claude web artifacts work</li></ol>
<p class="small muted" style="margin-top:18px">Made for task <a href="#" data-act="mock">#214</a> · MantaUI · from @tech-lead · 2 h ago</p>
</div>`;
const tpl3 = `<div class="win" data-panel="expanded" data-lib="fresh" data-rstate="ready">
<div class="tl" aria-hidden="true"><i></i><i></i><i></i></div>${sidebar("mantaui")}
<main class="main"><div class="stage">${projectTop("MantaUI", "Artifacts")}<div class="screen"><div class="page"><h1>MantaUI</h1><p class="lede">Everything agents made for MantaUI, newest first.</p>
<div class="chips"><button class="chip" type="button" aria-pressed="true" data-act="mock">All <span>31</span></button><button class="chip" type="button" data-act="mock">Text <span>4</span></button><button class="chip" type="button" data-act="mock">Links <span>6</span></button><button class="chip" type="button" data-act="mock">Files <span>9</span></button><button class="chip" type="button" data-act="mock">Reports <span>12</span></button></div>
<div class="card">
<div class="arow hl"><div class="akind">${ic.book}</div><div style="min-width:0"><div class="atitle" data-act="panel-open">Rendering generated HTML safely in Electron</div><div class="am"><span class="tag">Report</span><span class="tag" style="background:var(--accent-bg);color:var(--accent)">Research · 6 sources</span><span class="new">New</span> from @tech-lead · task #214 · 2 h ago</div></div><button type="button" class="btn p" style="width:96px;justify-content:center" data-act="panel-open">Read</button></div>
<div class="arow"><div class="akind">${ic.doc}</div><div style="min-width:0"><div class="atitle" data-act="mock">Box saturation: what fills memory at 10 jobs</div><div class="am"><span class="tag">Report</span>from @tech-lead · yesterday</div></div><button type="button" class="btn" style="width:96px;justify-content:center" data-act="mock">Read</button></div>
<div class="arow"><div class="akind">${ic.file}</div><div style="min-width:0"><div class="atitle" data-act="mock">research-notes-electron-iframes.md</div><div class="am"><span class="tag">File</span><s>a loose file in the worktree</s> → today's way, which the research report replaces</div></div><button type="button" class="btn" style="width:96px;justify-content:center" data-act="mock">Download</button></div>
</div></div></div></div></main>
<div class="scrim" data-act="panel-close"></div>
<section class="sheet" role="dialog" aria-label="Research report"><div class="sh-head"><div class="sh-tools"><button type="button" class="ib" data-act="panel-expand" aria-label="Expand"><span class="side-only">${ic.expand}</span><span class="ex-only">${ic.collapse}</span></button><button type="button" class="ib" data-act="panel-close" aria-label="Close">${ic.x}</button></div><span class="pill you"><i></i>Research</span><h2 class="sh-title">Rendering generated HTML safely in Electron</h2><div class="sh-sub">Report · from @tech-lead · task #214 · 2 h ago</div></div>
<div class="sh-body">${research}${composer("@tech-lead · task #214", "Ask a follow-up or push back on a finding…")}</div></section>
<div class="toast" role="status"></div></div>`;
const m3 = pageHtml({
  file: "research.html",
  title: "3 · A research artifact",
  sub: "Research ends as a readable report artifact with its findings, quotes and sources, tied to its project and task, findable in Artifacts, linked to its research-library entry.",
  whatChanges: `<ul>
<li><b>No new kind</b>: a research result is a <b>Report</b> (exists) that the box marks as research when the same task saved a library entry. The row says “Research · 6 sources”.</li>
<li><b>The Read panel renders the report's markdown</b> (today it shows it as plain text; the routine report page already uses the app's markdown renderer).</li>
<li><b>Findings with quotes and links</b> come from what the agent saved to the library in that task, so every quote is one the box checked against a fetched page.</li>
<li><b>The library entry</b> (fresh, stale or thin, how many sources, who used it) links to where entries are shown today: the agent's Research tab.</li>
<li>A loose <code>.md</code> file stays possible (Files), but agents are told to deliver research as a report.</li></ul>`,
  controls: g("Panel", "panel", [["closed", "Closed"], ["side", "Side panel"], ["expanded", "Expanded"]]) + g("Library entry", "lib", [["fresh", "Fresh"], ["stale", "Stale"], ["thin", "Thin"]]) + g("Report", "rstate", [["ready", "Ready"], ["loading", "Loading"]]),
  init: { panel: "expanded", lib: "fresh", rstate: "ready" },
  template: tpl3,
  feedback: false,
  extraJs: `Object.assign(window.ACTS,{'send':(w)=>{const ta=$('.cmp textarea',w),n=$('.cmp .note',w);n.hidden=false;if(!ta.value.trim()){n.className='note err';n.textContent='Write something first.';ta.focus();return}n.className='note';n.textContent='Sent to @tech-lead (task #214). It starts a new round.';ta.value=''},'mic-global':(w)=>{$('.cmp textarea',w).value='Does srcdoc really inherit our CSP in Electron 31? Check it.';}});`,
  notes: `<table><tr><th>A research page</th><td>When research is better shown than told (a comparison table, a chart), the agent delivers a <b>page</b> instead, and the same research marker and library link apply.</td></tr>
<tr><th>Private sources</th><td>Counted, never listed, as on the Research tab today.</td></tr></table>`,
});

// ================================================================ 4. feedback pins
const tpl4 = tpl1.replace('data-panel="side" data-pstate="ready" data-fb="off"', 'data-panel="expanded" data-pstate="ready" data-fb="on"');
const m4 = pageHtml({
  file: "feedback.html",
  title: "4 · Feedback pinned on the page",
  sub: "The agent marks where it wants your call; you add a note there, or pin one anywhere, typed or spoken, plus a note on the whole page. One Send takes them all to the agent.",
  whatChanges: `<ul>
<li><b>Marked spots</b>: the agent tags elements in its HTML (<code>data-feedback="headline"</code> with its question in <code>data-feedback-ask</code>). With Comment on, they show dashed, with a hollow number; their questions are listed under “Asked for feedback”.</li>
<li><b>Free pins</b>: click anywhere else on the page to drop a numbered pin there.</li>
<li><b>The note popover</b>: the agent's question, a text box, a mic for a voice note (the app's voice notes: transcript kept, audio playable). Add note keeps it as a draft.</li>
<li><b>The notes list takes no width</b>: a <b>Notes</b> button with a count is always in the bar, Comment on or off, and opens the list as a popover over the page. The page keeps the full width of the panel, side or expanded. Click a note to jump to its spot (the list closes).</li>
<li><b>One Send</b> (your decision) in the composer sends the pinned notes and the whole-page note as one message to the task that made the page. Until then nothing leaves.</li>
<li><b>A new version</b>: notes the agent addressed show as resolved (green) on their spot; a note whose element is gone is “Not placed” (<span class="prop">Proposed</span>) and keeps its words.</li></ul>`,
  controls: g("Step", "fbstep", [["marked", "Marked spots"], ["popover", "Free pin + note"], ["recording", "Voice note"], ["ready", "Ready to send"], ["sent", "Sent"], ["resolved", "New version (v4)"]]) + g("Notes list", "notes", [["closed", "Closed"], ["open", "Open"]]) + g("Panel", "panel", [["expanded", "Expanded"], ["side", "Collapsed to the side"]]) + g("Comment", "fb", [["on", "On"], ["off", "Off"]]),
  init: { panel: "expanded", pstate: "ready", fb: "on", fbstep: "marked" },
  template: tpl4,
  feedback: true,
  notes: `<table>
<tr><th>What the agent receives</th><td>One message in its task: the page and version, then per note its number, the spot (marked id and question, or “free pin”), the element (tag, a short CSS path, its visible text up to 120 characters), the note (typed text, or the voice note's transcript and a link to the audio), and on desktop a cropped screenshot of the spot. Then the whole-page note.</td></tr>
<tr><th>Why a popover, not a rail or a drawer</th><td>A rail still costs width while you read; a bottom drawer hides the bottom of the page and fights the composer. The list is a place you visit (to check what you wrote), not something to watch while pinning: the pins on the page and the count on the button already show it. The same popover works in the narrow side panel, where a side pane never fit.</td></tr>
<tr><th>Keyboard</th><td>Marked spots and pins are buttons in the page's tab order; Enter opens the note; Esc closes it. (Free pins need a pointer; with the keyboard, the whole-page note covers it.)</td></tr>
<tr><th>Not settled without users</th><td>Whether people find free pins without a hint, and whether “Not placed” notes get re-attached or ignored.</td></tr></table>`,
});

// ================================================================ 5. share link
const tpl5 = tpl1.replace('data-share="none"', 'data-share="none" data-sharefail="off"');
const m5 = pageHtml({
  file: "share.html",
  title: "5 · Sharing a public link",
  sub: "By default a page lives in Manta only. Share link is the explicit step that makes a public copy, with today's hosted pages.",
  whatChanges: `<ul>
<li><b>One press of Share link</b> makes the link and copies it: the popover shows the address, says it is a copy of this version without your notes, when it expires, and offers Stop sharing (the undo).</li>
<li><b>Under the hood it is today's hosted page</b> (<code>/pages/&lt;name&gt;</code> on the box's public address), so links people already share keep working.</li>
<li><b>While shared</b> a chip says so in the bar, with the time left. Pressing Share link again shows the same link; it never makes a second one.</li>
<li><b>Failure says why</b>: a tailnet-only box has no public address, so no link is made.</li></ul>`,
  controls: g("Share", "share", [["none", "Not shared"], ["creating", "Creating"], ["shared", "Link made"], ["closed", "Shared (popover closed)"], ["failed", "Failed"]]) + g("Box", "sharefail", [["off", "Public address"], ["on", "Tailnet only"]]) + g("Panel", "panel", [["expanded", "Expanded"], ["side", "Collapsed to the side"]]),
  init: { panel: "expanded", pstate: "ready", fb: "off", share: "none", sharefail: "off" },
  template: tpl5,
  feedback: true,
  notes: `<table><tr><th>Why no confirmation step</th><td>The press is the opt-in, and Stop sharing undoes it within the same popover. A confirm dialog would add a step you didn't ask for; listed as an open decision.</td></tr>
<tr><th>Expiry</th><td>Today's default for hosted pages: 24 hours. Whether shared pages should last longer is an open question.</td></tr></table>`,
});


// ================================================================ 6. inline HTML in the transcript
const bars = [[38,"Nov 3"],[44,"Nov 10"],[41,"Nov 17"],[52,"Nov 24"],[49,"Dec 1"],[61,"Dec 8"],[58,"Dec 15"],[71,"Dec 22"]];
const chartSnip = (h) => `<div class="sn">
<svg viewBox="0 0 520 ${h}" width="100%" role="img" aria-label="Invoices per week, rising from 38 to 71"><g font-family="system-ui" font-size="11" fill="#64748B">${bars.map(([v,l],i)=>{const bh=Math.round(v/75*(h-40));const x=20+i*62;return `<rect x="${x}" y="${h-22-bh}" width="40" height="${bh}" rx="4" fill="${i===7?'#0E9F6E':'#9FD9C3'}"/><text x="${x+20}" y="${h-26-bh}" text-anchor="middle" fill="#1C2530">${v}</text><text x="${x+20}" y="${h-6}" text-anchor="middle">${l}</text>`}).join("")}</g></svg></div>`;
const emptySnip = `<div class="sn"><div class="eo">
<div class="o"><p class="k">A · GUIDE</p><div class="ill"></div><h5>No invoices yet</h5><p>Send your first one in two minutes.</p><span class="b">Create an invoice</span></div>
<div class="o"><p class="k">B · IMPORT</p><div class="ill"></div><h5>Bring your invoices over</h5><p>Import from a CSV or your old tool.</p><span class="b2">Import invoices</span></div>
<div class="o tall"><p class="k">C · SAMPLE</p><div class="ill"></div><h5>See a sample invoice</h5><p>Explore with fake data first.</p><span class="b2">Open the sample</span></div>
<div class="o tall"><p class="k">D · CHECKLIST</p><div class="ill"></div><h5>Finish setup first</h5><p>3 of 5 steps left.</p><span class="b2">Continue setup</span></div>
</div></div>`;
const hx = (title, meta, body, cls = "", which = "chart") => `<div class="hx ${cls}"><div class="hx-h">${ic.pageI}<b>${title}</b><span class="muted small">${meta}</span><span class="sp"></span><button type="button" class="ib" data-act="snip-open" data-which="${which}" aria-label="Open over the page" title="Open over the page">${ic.expand}</button></div>
<div class="hx-ph ld" role="status" style="height:220px"><div><div class="spin"></div><p>Loading…</p></div></div>
<div class="hx-ph er" role="alert" style="height:220px"><div><p style="margin:0 0 8px;color:var(--tx1)">This didn't load. The message is complete without it.</p><button type="button" class="btn sm" data-act="snip-retry">Retry</button></div></div>
<div class="hx-b">${body}<div class="hx-more"><button type="button" class="btn sm" data-act="show-all">Show all</button></div><div class="less"><button type="button" class="btn sm ghost" data-act="show-less">Show less</button></div></div></div>`;
const tpl6 = `<div class="win" data-panel="closed" data-snip="ready" data-cap="off">
<div class="tl" aria-hidden="true"><i></i><i></i><i></i></div>${sidebar("envie")}
<main class="main"><div class="stage">${projectTop("Envie", "Conversation")}<div class="screen"><div class="chat">
<div class="msg u">How did invoice volume move this month? And show me two options for the empty invoices list.</div>
<div class="msg a"><p class="who"><span class="logo you"></span>Manta · 10:41</p>
<p>Invoices are up 46 % since early November; last week was the best yet (71).</p>
${hx("Invoices sent per week", "8 weeks · numbers as of 10:40", chartSnip(170), "", "chart")}
<p style="margin-top:12px">Two directions for the empty list: A pushes the first invoice, B helps people who already have invoices elsewhere.</p>
${hx("Empty invoices list", "two options", emptySnip, "capme", "empty")}
<p class="small muted" style="margin:8px 0 0">Want me to turn one into a full mockup page with spots for your feedback?</p></div>
</div></div>
<div class="chatc"><form onsubmit="return false"><input aria-label="Message Manta" placeholder="Message Manta…"><button type="button" class="ib" data-act="mock" data-msg="Mock: voice dictation, as today" aria-label="Dictate">${ic.mic}</button><button type="button" class="btn p" data-act="mock" data-msg="Mock: the chat composer, as today">Send</button></form></div>
</div></main>
<div class="scrim" data-act="panel-close"></div>
<section class="sheet" role="dialog" aria-label="Snippet"><div class="sh-head"><div class="sh-tools"><button type="button" class="ib" data-act="panel-close" aria-label="Close">${ic.x}</button></div><span class="pill you"><i></i>HTML</span><h2 class="sh-title sn-title">Invoices sent per week</h2><div class="sh-sub">In this conversation · Manta · 10:41 · <span class="sn-meta">numbers as of 10:40</span></div></div>
<div class="sh-body"><div class="pv-scroll"><div class="gp-wrap sn-chart">${chartSnip(300)}</div><div class="gp-wrap sn-empty" hidden>${emptySnip.replace(/ tall/g, "")}</div></div></div></section>
<div class="toast" role="status"></div></div>`;
const m6 = pageHtml({
  file: "transcript.html",
  title: "6 · HTML snippets inline in a chat",
  sub: "The same inline HTML component as in routine reports, in a conversation: a small chart and a small mockup inside Manta's answer, each opening large with ⤢.",
  whatChanges: `<ul>
<li><b>One component</b> for HTML shown in place: a header (title, a short meta such as “numbers as of 10:40”, ⤢) over a locked frame. It is today's inline widget card with three changes: <b>auto-height</b>, a <b>cap</b>, and <b>⤢</b>.</li>
<li><b>Auto-height</b>: the snippet takes its content's height, so no inner scrollbar and no dead space. The agent still gives a starting size, so the transcript doesn't jump while it loads.</li>
<li><b>Capped</b> at about 300 px in a chat: taller content fades out with <b>Show all</b>, which expands it <b>in place</b>: the snippet grows and the transcript with it; Show less folds it back (try “Tall snippet”).</li>
<li><b>⤢</b> opens the snippet <b>over the whole main section</b> directly, never in the small side panel; × returns to the chat.</li>
<li><b>Kept with the conversation</b>, not for 24 h: a snippet in an old chat still shows. It is not an artifact (no Ready row, not in Artifacts) unless the agent delivers it as a page.</li>
<li>No pins or Share on a snippet: you answer in the chat. A snippet worth reviewing becomes a page.</li></ul>`,
  controls: g("Snippets", "snip", [["ready", "Ready"], ["loading", "Loading"], ["error", "Didn't load"]]) + g("Tall snippet", "cap", [["off", "Fits"], ["on", "Over the cap"], ["all", "Show all (in place)"]]) + g("⤢", "panel", [["closed", "Closed"], ["expanded", "Open over the page"]]),
  init: { snip: "ready", cap: "off", panel: "closed" },
  template: tpl6,
  extraJs: `Object.assign(window.ACTS,{'snip-open':(w,a)=>{const c=a.dataset.which==='chart';$$('.sn-chart',w).forEach(x=>x.hidden=!c);$$('.sn-empty',w).forEach(x=>x.hidden=c);$('.sn-title',w).textContent=c?'Invoices sent per week':'Empty invoices list';$('.sn-meta',w).textContent=c?'numbers as of 10:40':'two options';setK('panel','expanded')},'snip-retry':(w)=>{setK('snip','loading');setTimeout(()=>setK('snip','ready'),900)}});`,
  notes: `<table><tr><th>How the agent makes one</th><td><code>widget_show</code>, as today. Width and height become a starting size instead of a fixed box; a call that relies on the fixed box still works.</td></tr>
<tr><th>Phone</th><td>Snippets show in the transcript as today's widget does (the same locked web view). The phone app gains auto-height, Show all in place and ⤢ to full screen; until it updates, it keeps drawing the fixed box.</td></tr></table>`,
});

// ================================================================ index
const idx = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HTML artifacts · mockups</title><style>${CSS}
.ix{max-width:880px;margin:0 auto;padding:28px 0 60px}.ix a.it{display:block;padding:16px 18px;border:1px solid var(--d-line);border-radius:12px;background:var(--d-card);margin:10px 0;color:inherit;text-decoration:none}.ix a.it:hover{border-color:#1764D8}.ix a.it b{font-size:15px}.ix a.it span{display:block;color:var(--d-mu);font-size:13.5px;margin-top:2px}</style></head><body><main class="ix doc">
<p class="ver"><b>${VERSION}</b> · mockups only, no product code. Each file shows the same window in light and dark, with mock controls for every state.</p>
<h1>Pages, research and feedback in Manta</h1><p class="sub">Mockups for <a href="../../2026-12-20-html-artifacts-proposal.md">the proposal</a>. Built in the work-modes visual language with the approved chrome (D).</p>
<div class="legend"><span><span class="new">New</span> a concept the product doesn't have, that you asked for</span><span><span class="prop">Proposed</span> my addition: needs your OK</span></div>
<a class="it" href="page-panel.html"><b>1 · A page opens inside Manta</b><span>From Artifacts, Ready for you or the chat card into the side panel, then expanded. Loading, failed, older version.</span></a>
<a class="it" href="report-funnel.html"><b>2 · A routine report with its chart</b><span>The Ronda pulse funnel drawn as a page by the run, shown inside the report; opened in the panel.</span></a>
<a class="it" href="research.html"><b>3 · A research artifact</b><span>A report with findings, quotes and sources, the research-library link, and the follow-up composer.</span></a>
<a class="it" href="feedback.html"><b>4 · Feedback pinned on the page</b><span>Marked spots, a free pin, the type / voice popover, the notes list, one Send, and the next version with resolved notes.</span></a>
<a class="it" href="share.html"><b>5 · Sharing a public link</b><span>Share link → a public copy on today's hosted pages; shared chip, Stop sharing, the failure when the box has no public address.</span></a>
<a class="it" href="transcript.html"><b>6 · HTML snippets inline in a chat</b><span>The same inline component as the report chart: a small chart and a small mockup in Manta's answer, capped, opening large with ⤢.</span></a>
</main></body></html>`;

const out = { "page-panel.html": m1, "report-funnel.html": m2, "research.html": m3, "feedback.html": m4, "share.html": m5, "transcript.html": m6, "index.html": idx };
for (const [f, html] of Object.entries(out)) writeFileSync(join(here, f), html);
console.log("wrote", Object.keys(out).join(", "));
