#!/usr/bin/env python3
"""Put the three Mermaid drawings into the page template. Each drawing is used as the tool wrote it, plus a title for screen readers."""
# The drawings: npx -y mermaid@13.0.0 render wide.mmd --format svg > wide.svg  (same for try, change)
import os, re
MM = os.path.dirname(os.path.abspath(__file__)) + '/'
OUT = os.path.join(MM, '..', 'proposal.html')
h = open(MM + 'template.html').read()
titles = {
    'WIDE': ('wide', 'You click, or you say it and the box picks one listed option. Either way the mockup\'s own control is pressed, then the named result is checked: done, or not done and why. Separately: you add a note or resize, the agent builds the next version, it is measured: the note is closed, or stays open with the reason.'),
    'TRY': ('try', 'You click, or you say it and the box picks one listed option. The mockup\'s own control is pressed, then the named result is checked: done, or not done and why.'),
    'CHANGE': ('change', 'You add a note or resize, the agent builds the next version, it is measured: the note is closed, or stays open with the reason.'),
}
for key, (name, title) in titles.items():
    svg = open(MM + name + '.svg').read().strip()
    assert ' id="' not in svg and '<script' not in svg and 'foreignObject' not in svg, name
    svg = svg.replace('role="img"', 'role="img" aria-label="' + title.replace('"', '&quot;') + '"', 1)
    assert '<!--' + key + '-->' in h, key
    h = h.replace('<!--' + key + '-->', svg)
pf = open(MM + 'perfect-freehand-1.2.3.min.js').read().strip()   # npx esbuild (export { getStroke } from 'perfect-freehand') --bundle --minify --format=iife --global-name=PF
assert '</script' not in pf and '/*PF*/' in h
h = h.replace('/*PF*/', pf)
assert not re.search(r'https?://(?!www\.w3\.org/2000/svg)', h), 'network reference'
open(OUT, 'w').write(h)
print(len(h), 'bytes -> proposal.html')
