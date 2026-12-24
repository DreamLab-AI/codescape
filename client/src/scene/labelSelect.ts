/**
 * Which labels are drawn, and where: at most `max`, the best first, none over
 * another, over a panel or a name tag, or cut by the edge of the screen. The
 * labels of what is selected and pointed at are always drawn; they move aside
 * if they have to. A label already shown stays unless a clearly better one
 * wants its place, so names do not blink while the layout moves.
 */

/** A box on screen, px from the top left. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface LabelCandidate {
  /** Index into the caller's list. */
  index: number;
  /** The middle of the box's lower edge, screen px. */
  x: number;
  y: number;
  /** Box size in px. */
  w: number;
  h: number;
  /** Higher wins. */
  score: number;
  /** Always placed; moved aside rather than dropped. */
  pinned?: boolean;
  /** Only the first of a group to find room is placed. */
  group?: string;
  /** Placed only with the label of this group, whose box has the room for it. */
  after?: string;
  /** May move this far sideways, in px, to keep clear of a panel or an edge. */
  slide?: number;
  /** What it is from one frame to the next. */
  key?: string;
}

export interface SelectOptions {
  max: number;
  width: number;
  height: number;
  /** Nothing is drawn under these. */
  panels?: readonly Box[];
  /** Name tags: only pinned labels ignore them. */
  tags?: readonly Box[];
  /** Keys of the labels on screen now. */
  shown?: ReadonlySet<string>;
}

/** A label to draw, moved by (dx, dy) px from where it was asked for. */
export interface Placed {
  index: number;
  dx: number;
  dy: number;
  box: Box;
}

/** Room a label needs round it before it appears; once shown it may use this up. */
const NEW_GAP = 4;
/** A shown label counts for this much more than a new one. */
const KEEP = 1.3;

export function labelScore(importance: number, distance: number): number {
  const d = Math.max(1e-3, distance);
  return (0.05 + importance) / (d * d);
}

export function overlaps(a: Box, b: Box, gap = 0): boolean {
  return a.left < b.right + gap && a.right > b.left - gap && a.top < b.bottom + gap && a.bottom > b.top - gap;
}

const boxOf = (c: LabelCandidate, dx: number, dy: number): Box => ({ left: c.x - c.w / 2 + dx, right: c.x + c.w / 2 + dx, top: c.y - c.h + dy, bottom: c.y + dy });

/** Candidates are not mutated. Returns the labels to draw, pinned ones first, then the best. */
export function selectLabels(candidates: readonly LabelCandidate[], opt: SelectOptions): Placed[] {
  const { width, height, panels = [], tags = [], shown } = opt;
  const kept = (c: LabelCandidate) => c.key !== undefined && (shown?.has(c.key) ?? false);
  const order = candidates
    .map((c) => ({ c, score: kept(c) ? c.score * KEEP : c.score }))
    .sort((a, b) => Number(b.c.pinned ?? false) - Number(a.c.pinned ?? false) || b.score - a.score)
    .map(({ c }) => c);
  const out: Placed[] = [];
  const groups = new Map<string, { c: LabelCandidate; at: Placed }>();
  const onScreen = (b: Box) => b.left >= 0 && b.right <= width && b.top >= 0 && b.bottom <= height;
  const clear = (b: Box, gap: number, over: readonly Box[]) => onScreen(b) && !panels.some((p) => overlaps(b, p)) && !over.some((t) => overlaps(b, t, gap)) && !out.some((o) => overlaps(b, o.box, gap));

  /** Sideways moves that bring the box off the edges and panels, the shortest first. */
  const sideways = (c: LabelCandidate, most: number): number[] => {
    const spots = [c.x, c.w / 2, width - c.w / 2, ...panels.flatMap((p) => [p.left - c.w / 2 - 2, p.right + c.w / 2 + 2])];
    return spots
      .map((x) => x - c.x)
      .filter((dx) => Math.abs(dx) <= most)
      .sort((a, b) => Math.abs(a) - Math.abs(b));
  };

  /** The nearest place in the window off every panel, clear of the labels so far if there is one. */
  const anywhere = (c: LabelCandidate): Placed => {
    const downs = [c.y, c.h + 1, height - 1, ...panels.flatMap((p) => [p.top - 2, p.bottom + c.h + 2]), ...out.flatMap((o) => [o.box.top, o.box.bottom + c.h])].map((y) => y - c.y);
    const spots = downs.flatMap((dy) => sideways(c, Infinity).map((dx) => ({ dx, dy }))).sort((a, b) => Math.hypot(a.dx, a.dy) - Math.hypot(b.dx, b.dy));
    const inSight = (b: Box) => onScreen(b) && !panels.some((p) => overlaps(b, p));
    const s = spots.find((d) => clear(boxOf(c, d.dx, d.dy), 0, [])) ?? spots.find((d) => inSight(boxOf(c, d.dx, d.dy))) ?? spots.find((d) => onScreen(boxOf(c, d.dx, d.dy)));
    // Wider than the window: its beginning is worth most.
    const { dx, dy } = s ?? { dx: c.w / 2 - c.x, dy: 0 };
    return { index: c.index, dx, dy, box: boxOf(c, dx, dy) };
  };

  for (const c of order) {
    if (out.length >= opt.max && !c.pinned) break;
    if (c.group !== undefined && groups.has(c.group)) continue;
    let at: Placed | null = null;
    if (c.after !== undefined) {
      // A second line goes with the first, wherever that one went.
      const lead = groups.get(c.after);
      if (!lead || Math.abs(lead.c.y - c.y) > c.h) continue;
      const { dx, dy } = lead.at;
      at = { index: c.index, dx, dy, box: boxOf(c, dx, dy) };
    } else if (c.pinned) {
      // Out of sight it is nobody's label; in sight it gets a place.
      if (!overlaps(boxOf(c, 0, 0), { left: 0, top: 0, right: width, bottom: height }, c.h)) continue;
      const step = c.h + 2;
      for (const dy of [0, -step, step, -2 * step, 2 * step, -3 * step, 3 * step]) {
        const dx = sideways(c, c.w).find((d) => clear(boxOf(c, d, dy), 0, []));
        if (dx === undefined) continue;
        at = { index: c.index, dx, dy, box: boxOf(c, dx, dy) };
        break;
      }
      at ??= anywhere(c);
    } else {
      const gap = kept(c) ? 0 : NEW_GAP;
      const moves = c.slide ? sideways(c, c.slide) : [0];
      const dx = moves.find((d) => clear(boxOf(c, d, 0), gap, tags));
      if (dx === undefined) continue;
      at = { index: c.index, dx, dy: 0, box: boxOf(c, dx, 0) };
    }
    if (c.group !== undefined) groups.set(c.group, { c, at });
    out.push(at);
  }
  return out;
}

/**
 * Keep the `k` highest-scoring candidates without sorting all of them
 * (binary min-heap; O(n log k)). Used to bound the collision pass at 100k nodes.
 */
export function topK<T extends { score: number }>(items: Iterable<T>, k: number): T[] {
  const heap: T[] = [];
  const up = (i: number) => {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].score <= heap[i].score) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const down = (i: number) => {
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && heap[l].score < heap[m].score) m = l;
      if (r < heap.length && heap[r].score < heap[m].score) m = r;
      if (m === i) return;
      [heap[m], heap[i]] = [heap[i], heap[m]];
      i = m;
    }
  };
  for (const it of items) {
    if (heap.length < k) {
      heap.push(it);
      up(heap.length - 1);
    } else if (k > 0 && it.score > heap[0].score) {
      heap[0] = it;
      down(0);
    }
  }
  return heap.sort((a, b) => b.score - a.score);
}
