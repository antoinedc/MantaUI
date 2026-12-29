// Drawings on a board (spec 2026-12-28-visual-mockups.md §7.5; the logic is the approved example's): the shape of a pen mark, arrow or box, its bounds, and `about`, the parts it points at.
// Points are `[x, y, pressure]` in the board's own pixels, at no zoom. A drawing is painted in the tools' overlay, never inside the board.
//
// One self-contained factory (turned to text into the page): it touches nothing but its arguments.

/* eslint-disable */
export function inkKit(window, document, locate, parts, getStroke) {
  var SVG = "http://www.w3.org/2000/svg";
  var MOST = 400;

  function r1(n) { return Math.round(n * 10) / 10; }
  function boxOf(pts) {
    var x = Math.min.apply(null, pts.map(function (p) { return p[0]; }));
    var y = Math.min.apply(null, pts.map(function (p) { return p[1]; }));
    var x2 = Math.max.apply(null, pts.map(function (p) { return p[0]; }));
    var y2 = Math.max.apply(null, pts.map(function (p) { return p[1]; }));
    return { x: r1(x), y: r1(y), w: r1(x2 - x), h: r1(y2 - y) };
  }
  /** The next point of a stroke: a pen keeps them all (thinned past the cap), an arrow and a box keep two. */
  function add(kind, pts, p) {
    if (kind !== "pen") return void (pts[1] = p);
    var last = pts[pts.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 2) return;
    pts.push(p);
    if (pts.length > MOST) for (var i = pts.length - 2; i > 0; i -= 2) pts.splice(i, 1);
  }
  function outline(pts) {
    var o = getStroke(pts, { size: 5, thinning: 0.5, smoothing: 0.5, streamline: 0.5 });
    if (!o.length) return "";
    var d = "M" + o[0][0].toFixed(1) + "," + o[0][1].toFixed(1) + " Q";
    for (var i = 0; i < o.length; i++) {
      var a = o[i], b = o[(i + 1) % o.length];
      d += a[0].toFixed(1) + "," + a[1].toFixed(1) + " " + ((a[0] + b[0]) / 2).toFixed(1) + "," + ((a[1] + b[1]) / 2).toFixed(1) + " ";
    }
    return d + "Z";
  }
  /** The SVG path of a drawing, and whether it is filled (a pen's outline) or stroked. */
  function path(kind, pts) {
    if (kind === "pen") return { d: outline(pts), fill: true };
    if (kind === "box") {
      var b = boxOf(pts);
      return { d: "M" + b.x + "," + b.y + " h" + b.w + " v" + b.h + " h" + -b.w + " Z", fill: false };
    }
    var from = pts[0], to = pts[1] || pts[0];
    var ang = Math.atan2(to[1] - from[1], to[0] - from[0]);
    function head(t) { return (to[0] - 13 * Math.cos(ang + t)).toFixed(1) + "," + (to[1] - 13 * Math.sin(ang + t)).toFixed(1); }
    return { d: "M" + from[0] + "," + from[1] + " L" + to[0] + "," + to[1] + " M" + head(0.5) + " L" + to[0] + "," + to[1] + " L" + head(-0.5), fill: false };
  }
  /** A `<g>` with the drawing: a wide unseen line to grab it by, and the mark. */
  function shape(kind, pts) {
    var p = path(kind, pts);
    var g = document.createElementNS(SVG, "g");
    ["hit", p.fill ? "fillink" : "line"].forEach(function (c) {
      var el = document.createElementNS(SVG, "path");
      el.setAttribute("class", p.fill && c === "hit" ? "hit fill" : c);
      el.setAttribute("d", p.d);
      g.appendChild(el);
    });
    return g;
  }
  function zoomOf(board) { return board.offsetWidth ? board.getBoundingClientRect().width / board.offsetWidth : 1; }
  /** A pointer event's place on a board, as a point of a drawing. */
  function pointOn(board, e) {
    var r = board.getBoundingClientRect(), k = zoomOf(board);
    return [r1((e.clientX - r.left) / k), r1((e.clientY - r.top) / k), e.pressure || 0.5];
  }

  /** What the agent is told a mark points at: the named parts under it, never a guess at what to build. */
  function about(kind, pts, dx, dy, board) {
    var r = board.getBoundingClientRect(), k = zoomOf(board);
    function at(p) { return [r.left + (p[0] + dx) * k, r.top + (p[1] + dy) * k]; }
    function under(p) {
      var q = at(p);
      var list = document.elementsFromPoint(q[0], q[1]);
      for (var i = 0; i < list.length; i++) {
        if (list[i] === board || !board.contains(list[i])) continue;
        for (var el = list[i]; el && el !== board; el = el.parentElement) if (parts.isPart(el)) return locate.nameOf(el);
      }
      return "the board";
    }
    var words;
    if (kind === "arrow") {
      var a = under(pts[0]), b = under(pts[1] || pts[0]);
      words = a === b ? "on " + a : "from " + a + " to " + b;
    } else {
      var bx = boxOf(pts);
      var lt = at([bx.x, bx.y]), rb = at([bx.x + bx.w, bx.y + bx.h]);
      var all = [];
      (function walk(el) { parts.down(el).forEach(function (c) { all.push(c); walk(c); }); })(board);
      // a part counts when nearly all of it is inside the mark
      var inside = all.filter(function (el) {
        var q = el.getBoundingClientRect();
        var w = Math.min(q.right, rb[0]) - Math.max(q.left, lt[0]), h = Math.min(q.bottom, rb[1]) - Math.max(q.top, lt[1]);
        return w > 0 && h > 0 && w * h >= 0.85 * q.width * q.height;
      });
      inside = inside.filter(function (el) { return !inside.some(function (o) { return o !== el && o.contains(el); }); });
      var names = inside.map(locate.nameOf);
      words = !names.length ? "on " + under([bx.x + bx.w / 2, bx.y + bx.h / 2])
        : (kind === "box" ? "around " : "over ") + (names.length > 3 ? names.slice(0, 3).join(", ") + " and " + (names.length - 3) + " more" : names.join(", "));
    }
    return words.slice(0, 160);
  }

  return { boxOf: boxOf, add: add, path: path, shape: shape, zoomOf: zoomOf, pointOn: pointOn, about: about };
}
/* eslint-enable */
