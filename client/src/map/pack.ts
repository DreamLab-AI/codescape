/**
 * Circle packing: place circles so that none overlap, as tightly as a greedy
 * front allows. The front is the ring of circles on the outside; each new circle
 * goes against the pair of ring neighbours nearest the middle, and ring members
 * it would overlap are taken out (Wang et al., "Visualization of large
 * hierarchical data by circle packing", 2006).
 */

export interface Circle {
  x: number;
  y: number;
  r: number;
}

interface Link {
  c: Circle;
  next: Link;
  prev: Link;
}

/** Put `c` against both `a` and `b`, on the outer side of a → b. */
function touchBoth(a: Circle, b: Circle, c: Circle): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy);
  if (d < 1e-9) {
    c.x = a.x + a.r + c.r;
    c.y = a.y;
    return;
  }
  const da = a.r + c.r;
  const db = b.r + c.r;
  // Distance along a→b, then off it.
  const u = (d * d + da * da - db * db) / (2 * d);
  const v = Math.sqrt(Math.max(0, da * da - u * u));
  c.x = a.x + (dx * u + dy * v) / d;
  c.y = a.y + (dy * u - dx * v) / d;
}

function overlaps(a: Circle, b: Circle): boolean {
  const d = a.r + b.r - 1e-6 * (a.r + b.r);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return d > 0 && d * d > dx * dx + dy * dy;
}

/**
 * Set `x`, `y` of every circle, in the order given (largest first packs best).
 * `aspect` over 1 grows the cluster sideways.
 */
export function pack(circles: readonly Circle[], aspect = 1): void {
  const n = circles.length;
  if (n === 0) return;
  circles[0].x = 0;
  circles[0].y = 0;
  if (n === 1) return;
  const [p, q] = circles;
  p.x = -q.r;
  q.x = p.r;
  q.y = 0;
  if (n === 2) return;
  const link = (c: Circle): Link => {
    const l = { c } as Link;
    l.next = l;
    l.prev = l;
    return l;
  };
  touchBoth(q, p, circles[2]);
  let a = link(p);
  let b = link(q);
  const third = link(circles[2]);
  a.next = third.prev = b;
  b.next = a.prev = third;
  third.next = b.prev = a;
  // How far a ring pair's middle is from the centre: new circles go to the nearest.
  const score = (l: Link): number => {
    const { c } = l;
    const o = l.next.c;
    const s = c.r + o.r || 1;
    return Math.hypot((c.x * o.r + o.x * c.r) / s / aspect, (c.y * o.r + o.y * c.r) / s);
  };
  for (let i = 3; i < n; i++) {
    const c = circles[i];
    const l = link(c);
    for (;;) {
      touchBoth(a.c, b.c, c);
      // Look both ways round the ring for an overlap, the nearer side first.
      let j = b.next;
      let k = a.prev;
      let sj = b.c.r;
      let sk = a.c.r;
      let hit = false;
      do {
        if (sj <= sk) {
          if (overlaps(j.c, c)) {
            b = j;
            hit = true;
            break;
          }
          sj += j.c.r;
          j = j.next;
        } else {
          if (overlaps(k.c, c)) {
            a = k;
            hit = true;
            break;
          }
          sk += k.c.r;
          k = k.prev;
        }
      } while (j !== k.next);
      if (!hit) break;
      a.next = b;
      b.prev = a;
    }
    l.prev = a;
    l.next = b;
    a.next = b.prev = l;
    // The next pair to try is the one nearest the middle.
    b = l;
    let best = score(a);
    for (let e = l.next; e !== b; e = e.next) {
      const s = score(e);
      if (s < best) {
        a = e;
        best = s;
      }
    }
    b = a.next;
  }
}

/** A circle round all of `circles`, within a percent or so of the smallest. */
export function enclose(circles: readonly Circle[]): Circle {
  if (circles.length === 0) return { x: 0, y: 0, r: 0 };
  let x = 0;
  let y = 0;
  let w = 0;
  for (const c of circles) {
    const a = c.r * c.r || 1e-9;
    x += c.x * a;
    y += c.y * a;
    w += a;
  }
  x /= w;
  y /= w;
  const reach = (px: number, py: number): [number, Circle] => {
    let far = circles[0];
    let r = -1;
    for (const c of circles) {
      const d = Math.hypot(c.x - px, c.y - py) + c.r;
      if (d > r) {
        r = d;
        far = c;
      }
    }
    return [r, far];
  };
  let [r, far] = reach(x, y);
  let best = { x, y, r };
  // Step towards the farthest edge, by less each time.
  for (let i = 1; i <= 60; i++) {
    const d = Math.hypot(far.x - x, far.y - y);
    if (d < 1e-9) break;
    const step = r / (i + 1) / d;
    x += (far.x - x) * Math.min(1, step);
    y += (far.y - y) * Math.min(1, step);
    [r, far] = reach(x, y);
    if (r < best.r) best = { x, y, r };
  }
  return best;
}
