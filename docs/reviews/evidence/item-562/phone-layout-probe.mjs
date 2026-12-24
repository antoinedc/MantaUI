// Item #562: how a phone-sized page lays a chat snippet out today (top document) and inside a one-frame wrapper with the box's own height script.
// Needs Playwright's browsers. Run: node --import ./scripts/testSandbox.mjs docs/reviews/evidence/item-562/phone-layout-probe.mjs   (E=c for Chromium, else WebKit)
import http from 'node:http';
import {webkit,chromium} from 'playwright-core';
import {withFrameScripts} from '../../../../src/server/framedHtml.mjs';
import {WIDGET_CSP} from '../../../../src/server/widgets.mjs';
import {sandboxedHtmlHeaders} from '../../../../src/server/htmlHeaders.mjs';
const vp='<meta name="viewport" content="width=device-width,initial-scale=1">';
const doc=(body,css='',v=vp)=>`<!doctype html><html><head><meta charset=utf-8>${v}<style>body{font:14px system-ui;margin:12px}${css}</style></head><body>${body}</body></html>`;
const grid='.g{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr))}.c{border:1px solid #ccc;padding:12px;border-radius:8px}svg{width:100%;height:150px;background:#def}';
const cards=n=>`<div class=g>${Array.from({length:n},(_,i)=>`<div class=c><b>Chart ${i}</b><svg></svg><p>Caption for this chart</p></div>`).join('')}</div>`;
const cmp=`<div class=g><div class=c><h3>Before</h3><ul>${'<li>One finding about the old flow, a full sentence</li>'.repeat(6)}</ul></div><div class=c><h3>After</h3><ul>${'<li>One finding about the new flow, a full sentence</li>'.repeat(6)}</ul></div></div>`;
const S={
 four_charts:[doc(cards(4),grid),1000,280],
 four_charts_no_viewport:[doc(cards(4),grid,''),1000,280],
 four_charts_width_only:[doc(cards(4),grid),1000,null],
 before_after:[doc(cmp,grid),960,260],
 small_chart:[doc('<b>Sales</b><svg></svg>',grid),520,196],
 small_chart_no_viewport:[doc('<b>Sales</b><svg></svg>',grid,''),520,196],
 full_height_100vh:[doc('<div class=w>Full height page</div>','body{margin:0}.w{min-height:100vh;padding:24px}'),520,300],
 fixed_900px:[doc('<div style="width:900px;height:200px;background:#fed">fixed</div>'),900,220],
 late_panel:[doc('<p>top</p><div id=p></div><script>setTimeout(()=>{p.innerHTML="<div style=height:240px;background:#efe>late</div>"},400)</script>'),520,120],
};
const wrap=n=>`<!doctype html><html><head>${vp}<style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style></head><body><iframe sandbox="allow-scripts" src="/doc/${n}"></iframe><script>window.H=[];addEventListener('message',e=>{if(e.source===document.querySelector('iframe').contentWindow&&e.data&&typeof e.data.height==='number')H.push(e.data.height)})</script></body></html>`;
const srv=http.createServer((q,r)=>{const [,k,n]=q.url.split('/');if(!S[n]){r.writeHead(404);return r.end()}
 if(k==='doc'){r.writeHead(200,sandboxedHtmlHeaders(WIDGET_CSP));r.end(withFrameScripts(S[n][0]))}else{r.writeHead(200,{'content-type':'text/html'});r.end(wrap(n))}}).listen(0);
const port=srv.address().port;const W=361;const sleep=ms=>new Promise(r=>setTimeout(r,ms));
for(const [en,b] of (process.env.E==='c'?[['chromium',chromium]]:[['webkit',webkit]])){console.log('launching',en);const br=await b.launch();console.log(en,br.version());
 console.log('snippet | box today | content drawn today (layout width) | reported heights, frame follows (cap 600) | final');
 for(const [n,[,w,h]] of Object.entries(S)){const box=h??w??120;
  const ctx=await br.newContext({viewport:{width:W,height:box},isMobile:true,hasTouch:true,deviceScaleFactor:3});
  const p=await ctx.newPage();await p.goto(`http://127.0.0.1:${port}/doc/${n}`);await sleep(700);
  const m=await p.evaluate(()=>{const r=document.createRange();r.selectNodeContents(document.body);const x=r.getBoundingClientRect();return{lw:document.documentElement.clientWidth,iw:innerWidth,b:Math.ceil(x.bottom+12)}});
  const scale=W/Math.max(m.lw,1);
  await p.setViewportSize({width:W,height:box});await p.goto(`http://127.0.0.1:${port}/wrap/${n}`);
  let cur=box,trace=[];const t0=Date.now();while(Date.now()-t0<2500){const l=await p.evaluate(()=>H[H.length-1]);const want=l?Math.min(600,l):cur;if(Math.abs(want-cur)>=2){cur=want;trace.push(l);await p.setViewportSize({width:W,height:cur})}await sleep(40)}
  const last=await p.evaluate(()=>H[H.length-1]);
  console.log(`${n} | ${box} | ${Math.round(m.b*scale)} (${m.lw}) | ${trace.slice(0,8).join('>')}${trace.length>8?'… '+trace.length:''} | says ${last}, card ${cur}`);
  await ctx.close();}
 await br.close();}
srv.close();
