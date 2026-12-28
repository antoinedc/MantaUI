/* dragging the selected element moves it: a line shows the place, and nothing in the page changes until you let go */
function dragMove(e) {
  const dx = e.clientX - mv.x, dy = e.clientY - mv.y, k = zoomNow(), el = mv.el;
  if (!mv.on) { if (Math.hypot(dx, dy) < 4) return; mv.on = true; surface.setPointerCapture(e.pointerId); el.classList.add('lifted'); viewer.classList.add('moving'); hov.hidden = true; }
  el.style.translate = `${dx / k}px ${dy / k}px`;
  const s = mv.slot = slotAt(e.clientX, e.clientY, el), sr = surface.getBoundingClientRect();
  drop.hidden = !s || noMove(el, s);
  if (!drop.hidden) {                                        // a line in the gap where it will land
    const p = s.p.getBoundingClientRect(), a = s.prev?.getBoundingClientRect(), b = s.next?.getBoundingClientRect();
    if (s.ax === 'y') { const y = a && b ? (a.bottom + b.top) / 2 : a ? a.bottom + 4 * k : b ? b.top - 4 * k : p.top + p.height / 2; drop.style.cssText = `left:${p.left - sr.left + 4}px;top:${y - sr.top - 1}px;width:${p.width - 8}px;height:2px`; }
    else { const x = a && b ? (a.right + b.left) / 2 : a ? a.right + 4 * k : b ? b.left - 4 * k : p.left + p.width / 2; drop.style.cssText = `left:${x - sr.left - 1}px;top:${p.top - sr.top + 4}px;width:2px;height:${p.height - 8}px`; }
  }
  placeOverlay();
}
function endMove(commit) {
  if (!mv) return; const { el, slot, on } = mv; mv = null; if (!on) return;
  swallowClick(); el.classList.remove('lifted'); viewer.classList.remove('moving'); el.style.removeProperty('translate'); tidyStyle(el); drop.hidden = true;
  if (commit && slot) moveTo(slot); else { placeOverlay(); if (!commit) say('', 'Move', `${nameOf(el)} stays where it was.`, 'Cancelled'); }
}
