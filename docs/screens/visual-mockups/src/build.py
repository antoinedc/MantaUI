#!/usr/bin/env python3
"""Put the three Mermaid drawings into the page template. Each drawing is used as the tool wrote it, plus a title for screen readers."""
import re, sys
MM = '/tmp/opencode/task-e0845a3a/mm/'
OUT = '/home/dev/projects/better-ui-visual-mockups-ready-for-voice-p-2/docs/screens/visual-mockups/proposal.html'
h = open('/tmp/opencode/task-e0845a3a/page/template.html').read()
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
assert not re.search(r'https?://(?!www\.w3\.org/2000/svg)', h), 'network reference'
open(OUT, 'w').write(h)
print(len(h), 'bytes ->', OUT)
