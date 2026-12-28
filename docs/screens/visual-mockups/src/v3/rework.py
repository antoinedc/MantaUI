import re, sys, os
os.chdir(os.path.dirname(os.path.abspath(__file__)))
T = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'template.html')
L = open(T).read().split('\n')
rd = lambda f: open(f).read().rstrip('\n').split('\n')
OFF = 524
def rep(a, b, new):  # old.js line numbers, inclusive
    L[a + OFF - 1:b + OFF] = new
assert L[OFF + 124 - 1].startswith('/* ================= 3. THE VIEWER'), L[OFF + 123]
assert L[OFF + 540 - 1].startswith('function drawComposer'), L[OFF + 539]
assert L[OFF + 644].startswith('/* ================= 5.') or L[OFF + 645].startswith('/* ================= 5.'), (L[OFF + 644], L[OFF + 645])
assert L[OFF + 503 - 1].startswith('/* ---- text, delete'), L[OFF + 502]
assert L[OFF + 473 - 1].startswith("$('#m-prev')"), L[OFF + 472]
assert L[OFF + 338 - 1].startswith('/* ---- the overlay'), L[OFF + 337]
assert L[OFF + 262 - 1].startswith('function reach'), L[OFF + 261]
rep(540, 644, rd('js4d.js'))
rep(503, 530, rd('js4c.js'))
rep(473, 501, rd('js4b.js'))
rep(338, 416, rd('js4a.js'))
rep(262, 263, ['function refresh() { applyPreviews(); drawChanges(); drawTools(); }'])
rep(124, 192, rd('js3.js'))
s = '\n'.join(L)
def sub(old, new, count=1, regex=False):
    global s
    n = len(re.findall(old, s, flags=re.S)) if regex else s.count(old)
    assert n >= 1, ('missing', old[:70])
    s = re.sub(old, lambda m: new, s, count=count, flags=re.S) if regex else s.replace(old, new, count)
sub("adding: false, tool: 'select', sel: null,", "adding: false, tool: 'use', lastDraw: 'pen', sel: null, edit: null, bub: null, at: new Map(), full: false,")
sub('<li data-n="Row ${r[0]}"><b>${r[0]}</b><span class="st ${r[1]}">${r[1]}</span><span class="age">${r[2]}</span></li>',
    '<li data-n="Row ${r[0]}"><b data-n="Name ${r[0]}">${r[0]}</b><span class="st ${r[1]}" data-n="State ${r[0]}">${r[1]}</span><span class="age" data-n="Age ${r[0]}">${r[2]}</span></li>')
sub('if (S.pressing || S.adding) return;', 'if (S.pressing) return;')
sub(r"function say\(kind, by, text, lead\) \{[^\n]*\}", "let sayT = 0;                                               // a short message over the canvas; it leaves by itself\nfunction say(kind, by, text, lead) { status.className = 'status ' + kind; status.innerHTML = `${esc(by)}${by.endsWith('Manta') ? ':' : ' ·'} ${lead ? `<b>${esc(lead)}.</b> ` : ''}${esc(text)}`; clearTimeout(sayT); sayT = setTimeout(() => { status.textContent = ''; }, 12000); }", regex=True)
sub("const board = e.target.closest?.('.board');", "const board = under(e.clientX, e.clientY)?.closest('.board');")
sub(r"S\.tool = 'select'; S\.sel = \{ n: n\.n \}; refresh\(\);[^\n]*\n[^\n]*\n", "S.tool = 'move'; S.adding = true; S.sel = { n: n.n }; refresh(); openBubble(n);   // one mark, then back to Move; the bubble takes your words\n", regex=True)
sub('follow(220); keepClear();', 'follow(220);')
sub("give it a ${thin(el)} in the note box, or move it again.` : 'The rest of the layout followed.'}", "resize it, or move it again.` : n.move?.stuck ? 'The layout decides the place here, so nothing moved on screen. Send still asks for it.' : 'The rest of the layout followed.'}")
sub(r"\$\('#n-send'\)\.onclick = \(\) => \{.*?setTimeout\(nextVersion, 1100\);\n\};", "$('#n-send').onclick = () => { setTool('use'); S.sending = true; drawChanges(); say('', 'Sent', 'The agent is building v4. (Simulated: it arrives in a moment.)'); setTimeout(nextVersion, 1100); };", regex=True)
sub(r"  \$\('#n-sent'\)\.textContent = `v4 arrived[^\n]*\n[^\n]*\n", "  S.sending = false; drawChanges();\n  say('k-done', 'v4', `Checked as built, without your previews: ${parts.join(', ')}.`, 'v4 is showing');\n  $('#chg-pop').showPopover();\n", regex=True)
sub(r"\$\('#n-reset'\)\.onclick = [^\n]*", "$('#n-reset').onclick = () => { hidePop('#chg-pop'); bubble.hidden = true; Object.assign(S, { state: 'ready', running: 8, rows: 'comfortable', version: 3, built: null, sel: null, notes: [], nextN: 1, seq: 1, hist: [], fut: [], tool: 'use', adding: false, bub: null, edit: null, sending: false }); $('#ver').textContent = 'v3'; buildBoards(); fit(); refresh(); say('', 'Start over', 'Back on v3, with nothing changed.'); };", regex=True)
sub(" $('#v-why').textContent = WHY_V;", '')
sub(r"const WHY_V = [^\n]*\n", '', regex=True)
# markup
a = s.index('<section class="wrap ex"'); b = s.index('</section>', a) + len('</section>')
s = s[:a] + open('markup.html').read().rstrip('\n') + s[b:]
sub('</main>', '</main>\n<dialog id="full" popover="manual" aria-label="Mockup, full size"></dialog>')
# css: drop what the old note box and toolbar strip needed
head, rest = s.split('</style>', 1)
dead = re.compile(r'^\s*(\.btn\[data-adding\]|\.zoomer|\.mbar \.why|\.tools|\.tbar|\.tg |\.hint|\.mine|\.handle|\.grip|\.composer|\.c-|#c-el|#r-size|\.notes|\.nsec|\.nempty|\.nacts|\.sentline|\.saybar|\.adding \.plane|\.moving \.plane|/\* the move grip|/\* words on the left|/\* the tools stay in reach|/\* the boards come before the lines|@media \(pointer: coarse\) \{ \.handle)')
keep = [ln for ln in head.split('\n') if not dead.match(ln)]
head = '\n'.join(keep)
head = head.replace('  .zoomer, .grip { display: none; }\n', '').replace('  .status { position: sticky; top: var(--th, 0px); z-index: 4; }\n', '')
s = head + open('style.css').read() + '</style>' + rest
open(T, 'w').write(s)
left = re.findall(r"setAdding|drawNotes|drawComposer|keepClear|settle\(|reach\(|grip\b|#c-[a-z]+|#n-add|#notesbtn|#hint|#t-hint|#mwhy|#voice|#zin|#zout|#zpct|S\.lift|'select'|#n-sent|openNote|\.zoomer", s)
print('leftovers:', sorted(set(left)))
