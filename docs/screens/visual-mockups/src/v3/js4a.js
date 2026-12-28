/* ---- the overlay: markers, the hover outline, the selection with its handles and its size, drawn over the page */
const marks = $('#marks'), selbox = $('#selbox'), hov = $('#hov'), drop = $('#drop'), bubble = $('#bubble'), HD = $$('[data-h]', surface);
const toneOf = n => !n.sent ? 'draft' : n.outcome?.tone === 'built' ? 'built' : n.outcome?.tone === 'open' || n.outcome?.tone === 'gone' ? 'open' : 'sent';
const toneWords = { draft: 'not sent yet', sent: 'sent, not checked', built: 'built in v4', open: 'still open' };
const selEl = () => S.sel?.key ? elOf(S.sel.key) : null;
const noteN = k => S.notes.find(n => n.n === k) ?? null;
const movable = el => isBoard(el) ? kids(plane).length > 1 : !isBoard(el.parentElement);
const rel = el => { const sr = surface.getBoundingClientRect(), r = el.getBoundingClientRect(); return { x: r.left - sr.left, y: r.top - sr.top, w: r.width, h: r.height }; };
const boxCss = b => `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
function placeOverlay() {
  const k = zoomNow(); marks.textContent = ''; S.at = new Map();
  for (const n of S.notes) {
    const el = elOf(n.key), tone = toneOf(n);
    const mark = (x, y, ink) => { const m = document.createElement('button'); m.type = 'button'; m.className = 'mark ' + tone + (ink ? ' inkm' : ''); m.textContent = n.n; m.style.left = x + 'px'; m.style.top = y + 'px'; m.setAttribute('aria-label', `Change ${n.n}, ${n.name}, ${toneWords[tone]}`); m.onclick = () => goToNote(n); marks.append(m); S.at.set(n.n, [x, y]); };
    if (n.draw) { if (!live(n) || !sameScreen(n.screen) || !shown(el)) continue; const [x, y] = boxOf(n.draw), b = rel(el); mark(b.x + (x + n.draw.dx) * k - 22, b.y + (y + n.draw.dy) * k - 22, true); continue; }
    if (!shown(el)) continue; const b = rel(el); mark(b.x + b.w - 10, b.y - 12);
  }
  const el = selEl(), on = S.adding && shown(el);
  selbox.hidden = !on; for (const h of HD) h.hidden = !on || S.tool !== 'move' || !!S.edit || !!mv?.on;
  if (on) {
    const b = rel(el), r = noteOn(el.dataset.k)?.size, now = { w: el.offsetWidth, h: el.offsetHeight };
    selbox.style.cssText = boxCss(b); selbox.classList.toggle('typing', !!S.edit);
    $('#sname').textContent = nameOf(el);
    /* the size is what the layout really gives; when that is not what you asked for, the label says both */
    const off = r ? changed(r).filter(([a]) => Math.abs(now[a] - r.to[a]) > 1) : [], size = $('#ssize');
    size.textContent = `${now.w} × ${now.h}` + (off.length ? ` · asked ${off.map(([a, , word]) => `${r.to[a]} ${word}`).join(', ')}` : ''); size.classList.toggle('warn', off.length > 0); size.hidden = !!S.edit;
    for (const h of HD) {
      const d = h.dataset.h;
      if (d.length === 2) { h.style.left = b.x + (d[1] === 'e' ? b.w : 0) + 'px'; h.style.top = b.y + (d[0] === 's' ? b.h : 0) + 'px'; }
      else if (d === 'n' || d === 's') { h.style.left = b.x + 8 + 'px'; h.style.width = Math.max(0, b.w - 16) + 'px'; h.style.top = b.y + (d === 's' ? b.h : 0) + 'px'; }
      else { h.style.top = b.y + 8 + 'px'; h.style.height = Math.max(0, b.h - 16) + 'px'; h.style.left = b.x + (d === 'e' ? b.w : 0) + 'px'; }
    }
  }
  placeBubble();
}
function follow(ms) { const end = performance.now() + ms, tick = () => { placeOverlay(); if (performance.now() < end) requestAnimationFrame(tick); }; requestAnimationFrame(tick); }

/* ---- what a click selects. As on a design canvas: the outer part first, a double-click goes one level in, and once you are inside,
   a click picks among the parts at that level. Ctrl or Cmd + click goes straight to the deepest part. */
const wrapper = el => isBoard(el.parentElement) && kids(el.parentElement).length === 1;    // a part that only wraps its whole board is passed over
const chainOf = t => { const c = []; for (let el = t; el && el !== plane; el = el.parentElement) if (el.dataset.k != null && !wrapper(el)) c.unshift(el); return c; };
const textAt = (x, y) => { const t = under(x, y); return t && t !== plane && textOnly(t) ? t : null; };
function pick(x, y, deep) {
  const t = under(x, y); if (!t || t === plane) return null;
  const c = chainOf(t), sel = selEl(); if (deep || c.length < 2) return c[c.length - 1] ?? null;
  return c.slice(1).find(el => el === sel || !sel || !el.contains(sel)) ?? c[c.length - 1];
}
const down = el => { const k = kids(el).filter(shown); return k.length === 1 && wrapper(k[0]) ? down(k[0]) : k; };
const up = el => { let p = el.parentElement; while (p && p !== plane && wrapper(p)) p = p.parentElement; return p && p !== plane ? p : null; };
const sibs = el => isBoard(el) ? kids(plane).filter(shown) : down(up(el));
function hover(e) {
  let el = null;
  if (e.pointerType === 'mouse' && S.adding && !S.edit && !space && e.target !== selbox && !e.target.closest(CHROME + ', [data-h]')) {
    const x = e.clientX, y = e.clientY;
    el = S.tool === 'move' ? (inkAt(x, y) ? null : pick(x, y, e.ctrlKey || e.metaKey)) : S.tool === 'text' ? textAt(x, y) : S.tool === 'comment' ? pick(x, y, true) : null;
    if (el && el === selEl()) el = null;
  }
  hov.hidden = !el; if (el) hov.style.cssText = boxCss(rel(el));
}
/* with a tool on, a sheet of glass lies over the page: a click is read by where it lands and never reaches the mockup */
document.addEventListener('click', e => {
  if (S.swallow) { S.swallow = false; e.preventDefault(); e.stopImmediatePropagation(); return; }
  if (!S.adding || S.edit || !surface.contains(e.target) || e.target.closest(CHROME)) return;
  e.preventDefault(); e.stopImmediatePropagation();
  const x = e.clientX, y = e.clientY;
  if (S.tool === 'text') { const t = under(x, y); if (t && t !== plane) startEdit(t); return; }
  if (S.tool === 'comment') {
    const g = inkAt(x, y); if (g) return openBubble(noteN(+g.dataset.draw));
    const el = pick(x, y, true); if (el) { const n = ensure(el.dataset.k); refresh(); openBubble(n); }
    return;
  }
  if (S.tool !== 'move') return;
  const g = inkAt(x, y); if (g) return selectNote(+g.dataset.draw);
  const el = pick(x, y, e.ctrlKey || e.metaKey);
  if (!el) return deselect();
  if (el === selEl()) { if ((e.pointerType || lastType) === 'touch') goIn(x, y); return; }   // by finger, a second tap goes in
  select(el);
}, true);
surface.addEventListener('dblclick', e => {
  if (S.tool !== 'move' || S.edit || e.target.closest(CHROME)) return;
  e.preventDefault(); const g = inkAt(e.clientX, e.clientY); if (g) return openBubble(noteN(+g.dataset.draw));
  goIn(e.clientX, e.clientY);
});
function goIn(x, y) {
  const sel = selEl(), t = under(x, y); if (!sel || !t) return;
  const c = chainOf(t), i = c.indexOf(sel);
  if (i >= 0 && i < c.length - 1) return select(c[i + 1]);
  if (i === c.length - 1) startEdit(sel);                    // nothing deeper: a text is edited in place
}
function select(el) { tidy(); S.sel = { key: el.dataset.k }; hov.hidden = true; refresh(); $('#sr').textContent = `${nameOf(el)} selected, ${el.offsetWidth} by ${el.offsetHeight}`; }
function selectNote(n) { tidy(); S.sel = { n }; refresh(); }
function deselect() { if (!S.sel) return; tidy(); S.sel = null; refresh(); $('#sr').textContent = 'Nothing selected'; }

/* ---- resize: corners and edges; the element keeps its place in the layout, so only its width and height change */
function resizeTo(size, step) {
  const el = selEl(); if (!el) return false;
  const n0 = noteOn(el.dataset.k), from = n0?.size?.from ?? { w: el.offsetWidth, h: el.offsetHeight }, was = n0?.size?.to ?? from, to = { ...was };
  for (const a of ['w', 'h']) if (size[a] != null) to[a] = Math.max(8, Math.min(1600, Math.round(size[a])));
  if (to.w === was.w && to.h === was.h) return false;
  if (step) snap();
  const n = ensure(el.dataset.k); n.size = { from, to }; if (!changed(n.size).length) n.size = null;
  tidy(); refresh(); return true;
}
const asked = () => { const el = selEl(), n = noteOn(el.dataset.k); return n?.size?.to ?? { w: el.offsetWidth, h: el.offsetHeight }; };
function startResize(e, d) { if (!selEl()) return; e.preventDefault(); surface.setPointerCapture(e.pointerId); rz = { id: e.pointerId, sx: d.includes('e') ? 1 : d.includes('w') ? -1 : 0, sy: d.includes('s') ? 1 : d.includes('n') ? -1 : 0, x: e.clientX, y: e.clientY, ...asked(), stepped: false }; }
function moveResize(e) { const k = zoomNow(); if (resizeTo({ w: rz.sx ? rz.w + rz.sx * (e.clientX - rz.x) / k : null, h: rz.sy ? rz.h + rz.sy * (e.clientY - rz.y) / k : null }, !rz.stepped)) rz.stepped = true; }
