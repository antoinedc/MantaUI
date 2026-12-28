/* ---- text: edited in place, on the element itself. The page keeps the delivered words; yours are a change like any other. */
let typing = false;                                          // one history step per visit to a field
const startTyping = () => { if (!typing) { typing = true; snap(); } };
function startEdit(el) {
  if (!textOnly(el)) return say('k-unclear', 'Text', `${nameOf(el)} is more than one piece of text. Go one level in, or leave a comment.`, 'Not changed');
  if (selEl() !== el) select(el);
  S.edit = { el, from: noteOn(el.dataset.k)?.txt?.from ?? el.textContent, was: el.textContent };
  el.setAttribute('contenteditable', 'plaintext-only'); if (el.contentEditable !== 'plaintext-only') el.contentEditable = 'true';
  viewer.classList.add('editing'); hov.hidden = true; placeOverlay();
  el.focus({ preventScroll: true }); const r = document.createRange(); r.selectNodeContents(el); getSelection().removeAllRanges(); getSelection().addRange(r);
}
function endEdit(keep) {
  const ed = S.edit; if (!ed) return; S.edit = null; const { el, from, was } = ed, v = el.textContent.replace(/\s+/g, ' ').trim();
  el.removeAttribute('contenteditable'); viewer.classList.remove('editing'); getSelection().removeAllRanges();
  el.textContent = was;                                      // back to what the notes say; the note below is what changes it
  if (keep && v && v !== was) { snap(); const n = ensure(el.dataset.k); n.txt = v !== from ? { from, to: v } : null; tidy(); }
  refresh(); surface.focus({ preventScroll: true });
}
document.addEventListener('pointerdown', e => { if (S.edit && !S.edit.el.contains(e.target)) endEdit(true); }, true);
plane.addEventListener('input', () => { if (S.edit) placeOverlay(); });
/* ---- Delete takes the selected element out of your preview, or removes the selected drawing */
function removeSel() {
  if (S.sel?.n != null) { const n = noteN(S.sel.n); if (!n) return; snap(); S.notes = S.notes.filter(x => x !== n); S.sel = null; tidy(); refresh(); return say('', 'Removed', `${n.name} is gone. Undo brings it back.`); }
  const el = selEl(); if (!el) return; snap(); ensure(el.dataset.k).del = true; S.sel = null; refresh();
  say('', 'Deleted', `${nameOf(el)} is out of your preview. Undo brings it back; Send asks the agent to remove it.`);
}
/* ---- a comment is a small bubble at its pin */
function openBubble(n) {
  if (!n) return; S.bub = n.n; const x = $('#b-x'), draft = !n.sent;
  $('#b-t').textContent = n.draw ? n.name : 'Comment'; $('#b-w').textContent = n.draw ? n.draw.about : 'on ' + n.name;
  x.value = n.text; x.readOnly = !draft; x.hidden = !draft && !n.text.trim();
  const o = $('#b-o'); o.hidden = !n.outcome; o.className = 'b-o ' + toneOf(n); o.textContent = n.outcome ? n.outcome.lines.join(' ') : '';
  $('#b-rm').hidden = !draft; $('#b-rm').textContent = n.draw ? 'Remove drawing' : 'Remove';
  bubble.hidden = false; placeOverlay(); (draft ? x : $('#b-ok')).focus({ preventScroll: true });
}
function closeBubble() { if (S.bub == null) return; S.bub = null; typing = false; bubble.hidden = true; tidy(); refresh(); }
function placeBubble() {
  if (S.bub == null) return; const at = S.at.get(S.bub); if (!at) { S.bub = null; bubble.hidden = true; return; }
  const W = surface.clientWidth, H = surface.clientHeight, w = bubble.offsetWidth, h = bubble.offsetHeight;
  let x = at[0] + 30, y = at[1]; if (x + w > W - 8) x = at[0] - w - 6; x = Math.max(8, x); if (S.canvas) y = Math.max(8, Math.min(y, H - h - 70));
  bubble.style.left = x + 'px'; bubble.style.top = y + 'px';
}
$('#b-x').addEventListener('input', e => { const n = noteN(S.bub); if (!n || n.sent) return; startTyping(); n.text = e.target.value; drawChanges(); });
$('#b-x').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); closeBubble(); surface.focus({ preventScroll: true }); } });
$('#b-ok').onclick = () => { closeBubble(); surface.focus({ preventScroll: true }); };
$('#b-rm').onclick = () => { const n = noteN(S.bub); if (!n) return; snap(); if (n.draw) S.notes = S.notes.filter(x => x !== n); else n.text = ''; if (S.sel?.n === n.n) S.sel = null; closeBubble(); surface.focus({ preventScroll: true }); };
