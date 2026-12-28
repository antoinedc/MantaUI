/* ================= 3. THE CANVAS: boards that pan and zoom (stacked on a phone) ================= */
const wide = matchMedia('(min-width: 760px)');
const zoomNow = () => S.canvas ? S.z.s : 1;
function applyView() { plane.style.transform = `translate(${S.z.x}px, ${S.z.y}px) scale(${S.z.s})`; plane.style.setProperty('--z', S.z.s); $('#zfit').textContent = Math.round(S.z.s * 100) + '%'; placeOverlay(); }
function fit() {
  if (!S.canvas) { S.z = { x: 0, y: 0, s: 1 }; return placeOverlay(); }
  const W = surface.clientWidth, H = surface.clientHeight, w = plane.offsetWidth, h = plane.offsetHeight;
  const s = Math.min((W - 32) / w, (H - 84) / h, 1.25);        // room below for the toolbar
  S.z = { s, x: (W - w * s) / 2, y: Math.max(8, (H - 60 - h * s) / 2) }; applyView();
}
function zoomTo(id) {
  if (!S.canvas) return $(`[data-board="${id}"]`, plane).scrollIntoView({ block: 'nearest' });
  const b = $(`[data-board="${id}"]`, plane), W = surface.clientWidth, H = surface.clientHeight;
  const s = Math.min((W - 48) / b.offsetWidth, (H - 100) / b.offsetHeight, 2);
  S.z = { s, x: W / 2 - (b.offsetLeft + b.offsetWidth / 2) * s, y: (H - 60) / 2 - (b.offsetTop + b.offsetHeight / 2) * s }; applyView();
}
function zoomAt(cx, cy, factor) {
  const r = surface.getBoundingClientRect(), px = cx - r.left, py = cy - r.top, s = Math.min(4, Math.max(.2, S.z.s * factor)), k = s / S.z.s;
  S.z = { s, x: px - (px - S.z.x) * k, y: py - (py - S.z.y) * k }; applyView();
}
const centre = f => { const r = surface.getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, f); };
$('#zfit').onclick = fit;
plane.addEventListener('click', e => { const b = e.target.closest('[data-zoom]'); if (b) zoomTo(b.dataset.zoom); });
/* Ctrl or Cmd + wheel (and a trackpad pinch, which arrives the same way) zooms at the pointer. A plain wheel pans when the canvas
   fills the window; inside this page it is left alone, so the page keeps scrolling. */
surface.addEventListener('wheel', e => {
  if (!S.canvas) return;
  if (e.ctrlKey || e.metaKey) { e.preventDefault(); return zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * .002 * (e.deltaMode ? 16 : 1))); }
  if (!S.full) return;
  e.preventDefault(); const side = e.shiftKey && !e.deltaX; S.z.x -= side ? e.deltaY : e.deltaX; S.z.y -= side ? 0 : e.deltaY; applyView();
}, { passive: false });

/* one pointer at a time: it pans, draws, moves a drawing, moves the selected element or resizes it */
let pan = null, dr = null, dm = null, mv = null, rz = null, space = false, lastType = 'mouse';
const DRAW = ['pen', 'arrow', 'box'], CHROME = '.dock, .zbtn, .bubble, .mark, .status';
const under = (x, y) => document.elementsFromPoint(x, y).find(n => plane.contains(n) && !n.closest('.ink'))?.closest('[data-k]') ?? null;
const inkAt = (x, y) => document.elementsFromPoint(x, y).find(n => n.closest?.('[data-draw]'))?.closest('[data-draw]') ?? null;
surface.addEventListener('pointerdown', e => {
  lastType = e.pointerType;
  if (e.button !== 0 || pan || dr || dm || mv || rz || S.edit || e.target.closest(CHROME)) return;
  if (S.bub != null) closeBubble();
  if (S.adding) surface.focus({ preventScroll: true });
  const pt = { id: e.pointerId, x: e.clientX, y: e.clientY };
  if (S.canvas && (S.tool === 'hand' || space)) { pan = { ...pt, tx: S.z.x, ty: S.z.y, moved: false, free: true }; return; }
  if (DRAW.includes(S.tool)) return startDraw(e);
  if (S.tool === 'move') {
    const h = e.target.closest('[data-h]'); if (h) return startResize(e, h.dataset.h);
    const shape = inkAt(e.clientX, e.clientY); if (shape) { dm = { ...pt, n: +shape.dataset.draw, moved: false }; return; }
    const sel = selEl(); if (e.target === selbox && sel && movable(sel)) mv = { ...pt, el: sel, slot: null, on: false };
    return;
  }
  if (S.tool === 'use' && S.canvas && !e.target.closest('button, a, input')) pan = { ...pt, tx: S.z.x, ty: S.z.y, moved: false, free: false };
});
surface.addEventListener('pointermove', e => {
  if (dr && e.pointerId === dr.id) return moveDraw(e);
  if (dm && e.pointerId === dm.id) return dragDrawing(e);
  if (rz && e.pointerId === rz.id) return moveResize(e);
  if (mv && e.pointerId === mv.id) return dragMove(e);
  if (!pan || e.pointerId !== pan.id) return hover(e);
  const dx = e.clientX - pan.x, dy = e.clientY - pan.y;
  if (!pan.moved) {
    if (Math.hypot(dx, dy) < 4) return;
    if (!pan.free && e.pointerType === 'touch' && Math.abs(dy) > Math.abs(dx)) { pan = null; return; }   // a finger moving up or down is scrolling the page
    pan.moved = true; surface.setPointerCapture(e.pointerId); surface.classList.add('panning'); hov.hidden = true;
  }
  S.z.x = pan.tx + dx; S.z.y = pan.ty + dy; applyView();
});
surface.addEventListener('pointerleave', () => { hov.hidden = true; });
const swallowClick = () => { S.swallow = true; setTimeout(() => { S.swallow = false; }, 0); };
function endPointer(e) {
  if (dr && e.pointerId === dr.id) return endDraw(e.type === 'pointerup');
  if (dm && e.pointerId === dm.id) return endDragDrawing();
  if (rz && e.pointerId === rz.id) { rz = null; return swallowClick(); }
  if (mv && e.pointerId === mv.id) return endMove(e.type === 'pointerup');
  if (!pan || e.pointerId !== pan.id) return;
  if (pan.moved) swallowClick(); pan = null; surface.classList.remove('panning');
}
surface.addEventListener('pointerup', endPointer); surface.addEventListener('pointercancel', endPointer);
function layoutMode() {
  S.canvas = wide.matches;
  if (!S.canvas) { plane.style.transform = ''; if (S.full) setFull(false); if (S.tool === 'hand' || DRAW.includes(S.tool)) setTool('move'); }
  drawTools(); fit();
}
wide.addEventListener('change', layoutMode);
new ResizeObserver(() => { if (S.canvas) fit(); else placeOverlay(); }).observe(surface);
/* Full size: the canvas fills the window, as it would in the viewer. Not a modal dialog: Esc has to step out of the selection one
   level at a time, and a modal's Esc closes it. The page behind is made inert instead. */
function setFull(on) {
  if (on === S.full) return; S.full = on; const d = $('#full'), b = $('#fullbtn');
  if (on) { d.append(viewer); d.showPopover(); } else { d.hidePopover(); $('#vslot').append(viewer); }
  $('main').inert = on; document.documentElement.classList.toggle('full', on);
  b.setAttribute('aria-pressed', String(on)); b.title = on ? 'Back to the page' : 'Full size'; b.setAttribute('aria-label', b.title);
  fit(); b.focus({ preventScroll: true });
}
$('#fullbtn').onclick = () => setFull(!S.full);
