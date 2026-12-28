/* ---- the toolbar: one tool is on. "Use" leaves the mockup alone; every other tool reads your clicks itself. */
function drawTools() {
  const draw = DRAW.includes(S.tool), end = S.version !== 3;
  viewer.dataset.tool = S.tool; viewer.classList.toggle('adding', S.adding); viewer.classList.toggle('drawing', draw); viewer.classList.toggle('selecting', S.tool === 'move');
  for (const b of $$('#tbar [data-tool]')) { const t = b.dataset.tool; b.setAttribute('aria-pressed', String(t === S.tool || (t === 'draw' && draw))); b.setAttribute('aria-disabled', String(end && !['use', 'hand'].includes(t))); }
  $('#kinds').hidden = !draw; for (const b of $$('#kinds [data-kind]')) b.setAttribute('aria-pressed', String(b.dataset.kind === S.tool));
}
function setTool(t) {
  if (t === 'draw') t = S.lastDraw;
  if (!S.canvas && (t === 'hand' || DRAW.includes(t))) return;
  if (S.version !== 3 && !['use', 'hand'].includes(t)) return say('', 'v4', 'The example ends at v4. Start over, in the list of changes, to edit again.');
  if (S.edit) endEdit(true); if (mv) endMove(false); closeBubble();
  if (DRAW.includes(t)) S.lastDraw = t;
  if (t !== 'move') { tidy(); S.sel = null; }
  S.tool = t; S.adding = t !== 'use'; hov.hidden = true; refresh();
}
$('#tbar').addEventListener('click', e => { const b = e.target.closest('[data-tool]'); if (b) setTool(b.dataset.tool); });
$('#kinds').addEventListener('click', e => { const b = e.target.closest('[data-kind]'); if (b) setTool(b.dataset.kind); });
$('#t-undo').onclick = undo; $('#t-redo').onclick = redo;
/* one tab stop for the toolbar, arrow keys inside it: the browser does this where it knows focusgroup, this does it elsewhere */
if (!('focusGroup' in HTMLElement.prototype)) {
  const bar = $('#tbar'), all = () => $$('button', bar), tab = b => { for (const x of all()) x.tabIndex = x === b ? 0 : -1; };
  tab(all()[0]); bar.addEventListener('focusin', e => tab(e.target));
  bar.addEventListener('keydown', e => { const l = all().filter(shown), i = l.indexOf(e.target), to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: l.length - 1 }[e.key]; if (to == null || i < 0) return; e.preventDefault(); l[(to + l.length) % l.length].focus(); });
}
/* ---- keys. Letters and arrows act only while the canvas or its toolbar has focus, never while you type. */
const TOOL_KEY = { v: 'move', h: 'hand', t: 'text', c: 'comment', p: 'draw' };
document.addEventListener('keydown', e => {
  if (!viewer.contains(e.target)) return;
  const mod = e.ctrlKey || e.metaKey, key = e.key, t = e.target, onCanvas = t === surface;
  if (S.edit) {
    if (key === 'Escape' || (key === 'Enter' && !e.isComposing && e.keyCode !== 229)) { e.preventDefault(); endEdit(true); }
    else if (key === ' ' && S.edit.el.matches('button')) { e.preventDefault(); document.execCommand('insertText', false, ' '); }   // a space would press the button
    return;
  }
  if (t.matches('input, textarea')) { if (key === 'Escape') { closeBubble(); surface.focus({ preventScroll: true }); } return; }
  if (mod && !e.altKey && key.toLowerCase() === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if (mod && key.toLowerCase() === 'y') { e.preventDefault(); return redo(); }
  const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key], el = selEl();
  if (key === 'Escape') {                                    // one step out at a time
    if ($('.pop:popover-open')) return;
    if (mv) return endMove(false); if (dr) return endDraw(false); if (S.bub != null) return closeBubble();
    if (S.sel) { const p = el && up(el); return p ? select(p) : deselect(); }
    if (!['use', 'move'].includes(S.tool)) setTool('move');
    return;
  }
  if (mod || e.altKey) {                                     // Ctrl or Cmd + arrows resize what is selected
    if (mod && arrow && onCanvas && el && S.tool === 'move') { e.preventDefault(); const s = asked(), d = e.shiftKey ? 10 : 1; resizeTo({ w: arrow[0] ? s.w + arrow[0] * d : null, h: arrow[1] ? s.h + arrow[1] * d : null }, true); }
    return;
  }
  if (!onCanvas && !t.closest('.dock')) return;
  if (!e.shiftKey && TOOL_KEY[key.toLowerCase()]) { e.preventDefault(); return setTool(TOOL_KEY[key.toLowerCase()]); }
  if (!onCanvas) return;
  if (key === ' ') { e.preventDefault(); if (S.canvas && !e.repeat) { space = true; viewer.classList.add('space'); hov.hidden = true; } return; }
  if (S.canvas && e.shiftKey && e.code === 'Digit1') { e.preventDefault(); return fit(); }
  if (S.canvas && (key === '+' || key === '=')) { e.preventDefault(); return centre(1.25); }
  if (S.canvas && key === '-') { e.preventDefault(); return centre(.8); }
  const panBy = () => { if (arrow && S.canvas) { e.preventDefault(); S.z.x -= arrow[0] * 40; S.z.y -= arrow[1] * 40; applyView(); } };
  if (S.tool !== 'move') return panBy();
  if (key === 'Enter') {
    e.preventDefault();
    if (S.sel?.n != null) return openBubble(noteN(S.sel.n));
    if (e.shiftKey) { const p = el && up(el); if (p) select(p); return; }
    if (!el) { const b = kids(plane).find(shown); if (b) select(b); return; }
    const c = down(el)[0]; return c ? select(c) : startEdit(el);
  }
  if (key === 'Tab' && el) { const s = sibs(el), nx = s[(s.indexOf(el) + (e.shiftKey ? -1 : 1) + s.length) % s.length]; e.preventDefault(); if (nx && nx !== el) select(nx); return; }
  if ((key === 'Delete' || key === 'Backspace') && S.sel) { e.preventDefault(); return removeSel(); }
  if (arrow && el) { e.preventDefault(); if (movable(el)) moveTo(stepSlot(el, arrow[0] + arrow[1])); return; }
  panBy();
});
const noSpace = () => { space = false; viewer.classList.remove('space'); };
document.addEventListener('keyup', e => { if (e.key === ' ') noSpace(); }); addEventListener('blur', noSpace);

/* ---- the changes: one quiet count in the head, the list on request, one Send */
function placePop(pop, btn) { const r = btn.getBoundingClientRect(), w = Math.min(380, innerWidth - 24); pop.style.top = Math.round(r.bottom + 6) + 'px'; pop.style.left = Math.round(Math.max(12, Math.min(r.right - w, innerWidth - w - 12))) + 'px'; }
for (const [p, b] of [['#chg-pop', '#chg'], ['#say-pop', '#mic']]) $(p).addEventListener('beforetoggle', e => { if (e.newState === 'open') placePop($(p), $(b)); });
const hidePop = id => { const p = $(id); if (p.matches(':popover-open')) p.hidePopover(); };
$('#say').addEventListener('click', () => hidePop('#say-pop'));
/** Back to a change: only the mockup's declared screen choices are set again. Product actions (Start a sandbox) are never replayed. */
function goToNote(n, fromList) {
  hidePop('#chg-pop');
  if (elOf(n.key) || n.draw) for (const [c, v] of Object.entries(n.screen)) { const opt = optionOf(c, v); if (opt.getAttribute('aria-pressed') !== 'true') press(opt); }
  const el = elOf(n.key);
  if (!shown(el) || (n.draw && n.sent)) return say(!n.sent ? '' : toneOf(n) === 'built' ? 'k-done' : 'k-changed', 'Change ' + n.n, n.sent ? n.outcome.lines.join(' ') : `${n.name} is out of your preview. Undo, or remove this change in the list, to bring it back.`);
  if (fromList) { if (S.canvas) zoomTo(n.key.split('|')[0]); else el.scrollIntoView({ block: 'center' }); }
  openBubble(n);
}
function drawChanges() {
  const mine = S.notes.filter(n => !n.sent), v4 = S.version === 4, plural = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
  const item = n => {
    const t = toneOf(n), ch = n.draw ? [`${n.name} ${n.draw.about}`] : changeWords(n);
    return `<li><button type="button" class="ni" data-note="${n.n}"><span class="mark ${t}${n.draw ? ' inkm' : ''}">${n.n}</span><span class="b"><span class="w">${esc(n.draw ? 'Drawing' : n.name)} · board ${boardName(n.key)}${sameScreen(n.screen) ? '' : ' · on ' + esc(screenWords(n.screen))}</span>${ch.length ? `<span class="tx">${esc(ch.join(' · '))}</span>` : ''}${n.text.trim() ? `<span class="tx">“${esc(n.text.trim())}”</span>` : ''}${n.outcome ? `<span class="o ${t}">${esc(n.outcome.lines.join(' '))}</span>` : ''}</span></button>${n.sent ? '' : `<button type="button" class="ib sm" data-rm="${n.n}" aria-label="Remove change ${n.n}" title="Remove this change"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg></button>`}</li>`;
  };
  $('#n-body').innerHTML = S.notes.length ? `<ul class="nlist">${[...mine, ...S.notes.filter(n => n.sent)].map(item).join('')}</ul>` : '<p class="xs">Nothing changed yet.</p>';
  const chip = $('#chg'); chip.hidden = !S.notes.length && !v4; chip.textContent = S.sending ? 'Sending…' : v4 ? `v4 · ${plural(S.notes.length, 'answer')}` : plural(mine.length, 'change');
  $('#n-send').hidden = !mine.length || v4 || S.sending; $('#n-reset').hidden = !v4;
  const u = $('#t-undo'), r = $('#t-redo'); u.hidden = r.hidden = v4 || !(S.hist.length || S.fut.length);
  u.setAttribute('aria-disabled', String(!S.hist.length)); r.setAttribute('aria-disabled', String(!S.fut.length));
}
$('#n-body').addEventListener('click', e => {
  const rm = e.target.closest('[data-rm]'), go = e.target.closest('[data-note]');
  if (rm) { const n = noteN(+rm.dataset.rm); if (!n) return; snap(); S.notes = S.notes.filter(x => x !== n); if (S.sel?.n === n.n) S.sel = null; applyOrder(); tidy(); refresh(); if (!S.notes.length) hidePop('#chg-pop'); }
  else if (go) goToNote(noteN(+go.dataset.note), true);
});
