import { describe, expect, it } from 'vitest';
import { labelScore, overlaps, selectLabels, topK, type Box, type LabelCandidate, type SelectOptions } from '../scene/labelSelect';

const opt: SelectOptions = { max: 300, width: 1000, height: 800 };
const c = (index: number, x: number, y: number, score: number, extra: Partial<LabelCandidate> = {}): LabelCandidate => ({ index, x, y, w: 60, h: 16, score, key: `k${index}`, ...extra });
const chosen = (cands: LabelCandidate[], more: Partial<SelectOptions> = {}) => selectLabels(cands, { ...opt, ...more }).map((p) => p.index);
const none = (boxes: Box[]) => boxes.every((a, i) => boxes.every((b, j) => j <= i || !overlaps(a, b)));

describe('label selection', () => {
  it('scores by importance over distance squared', () => {
    expect(labelScore(1, 10)).toBeGreaterThan(labelScore(1, 20));
    expect(labelScore(1, 10) / labelScore(1, 20)).toBeCloseTo(4, 6);
    expect(labelScore(0.9, 10)).toBeGreaterThan(labelScore(0.1, 10));
  });

  it('keeps the best of those that overlap, and all that do not', () => {
    expect(chosen([c(1, 100, 100, 1), c(2, 110, 102, 5), c(3, 400, 100, 0.5)])).toEqual([2, 3]);
    expect(chosen([c(1, 100, 100, 1), c(2, 100, 140, 1), c(3, 300, 100, 1)]).sort()).toEqual([1, 2, 3]);
  });

  it('never lets two overlap, however many there are', () => {
    let seed = 5;
    const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const many = Array.from({ length: 3000 }, (_, i) => c(i, r() * 1000, r() * 800, r(), { w: 20 + r() * 200, pinned: i < 2, slide: i % 50 ? undefined : 80 }));
    const out = selectLabels(many, { ...opt, panels: [{ left: 0, top: 0, right: 270, bottom: 500 }], tags: [{ left: 500, top: 300, right: 600, bottom: 330 }] });
    expect(out.length).toBeGreaterThan(50);
    expect(none(out.map((p) => p.box))).toBe(true);
  });

  it('always draws what is selected and pointed at, one beside the other', () => {
    const out = selectLabels([c(1, 100, 100, 100), c(2, 105, 100, 1, { pinned: true }), c(3, 102, 104, 0, { pinned: true })], opt);
    expect(out.map((p) => p.index)).toEqual([2, 3]);
    expect(none(out.map((p) => p.box))).toBe(true);
  });

  it('moves the label of what is pointed at off a panel and the edge', () => {
    const panel = { left: 0, top: 0, right: 270, bottom: 800 };
    const out = selectLabels([c(1, 280, 300, 1, { pinned: true, w: 100 }), c(2, 990, 300, 0, { pinned: true, w: 100 })], { ...opt, panels: [panel] });
    expect(out[0].box.left).toBeGreaterThanOrEqual(270);
    expect(out[1].box.right).toBeLessThanOrEqual(1000);
  });

  it('keeps such a label whole wherever its node is: in a corner, or in the middle of a wide panel', () => {
    const panels = [{ left: 100, top: 100, right: 900, bottom: 700 }];
    for (const [x, y] of [[-5, -3], [1003, 799], [500, 400], [150, 690]]) {
      const [{ box }] = selectLabels([c(1, x, y, 1, { pinned: true, w: 180, h: 20 })], { ...opt, panels });
      expect(box.left >= 0 && box.top >= 0 && box.right <= 1000 && box.bottom <= 800, `${x},${y}`).toBe(true);
      expect(none([box, ...panels]), `${x},${y}`).toBe(true);
    }
    // One wider than the window shows its beginning.
    expect(selectLabels([c(1, 500, 400, 1, { pinned: true, w: 1500 })], opt)[0].box.left).toBe(0);
  });

  it('draws none that a panel, a name tag or the edge would cut', () => {
    const box = { left: 80, top: 80, right: 95, bottom: 90 };
    expect(chosen([c(1, 100, 100, 1)], { panels: [box] })).toEqual([]);
    expect(chosen([c(1, 100, 100, 1)], { tags: [box] })).toEqual([]);
    expect(chosen([c(1, 100, 100, 1, { pinned: true })], { tags: [box] })).toEqual([1]);
    expect(chosen([c(1, 20, 100, 1), c(2, 100, 5000, 1)])).toEqual([]);
    expect(selectLabels([c(1, 20, 100, 1, { slide: 40 })], opt)[0].dx).toBeCloseTo(10);
  });

  it('a label on screen holds its place against one only a little better', () => {
    const pair = [c(1, 100, 100, 1), c(2, 110, 100, 1.2)];
    expect(chosen(pair)).toEqual([2]);
    expect(chosen(pair, { shown: new Set(['k1']) })).toEqual([1]);
    expect(chosen([pair[0], c(2, 110, 100, 2)], { shown: new Set(['k1']) })).toEqual([2]);
    // Two that just touch: both stay if they were there, but the second does not appear.
    const close = [c(1, 100, 100, 2), c(2, 162, 100, 1)];
    expect(chosen(close)).toEqual([1]);
    expect(chosen(close, { shown: new Set(['k1', 'k2']) })).toEqual([1, 2]);
  });

  it('stops at the most it may draw', () => {
    const many = Array.from({ length: 2000 }, (_, k) => c(k, (k % 40) * 24 + 20, Math.floor(k / 40) * 15 + 20, 1, { w: 8, h: 8 }));
    expect(chosen(many)).toHaveLength(300);
  });

  it('topK keeps the k best without a full sort', () => {
    const items = Array.from({ length: 1000 }, (_, i) => ({ score: (i * 7919) % 1000 }));
    const best = topK(items, 5).map((x) => x.score);
    expect(best).toEqual([999, 998, 997, 996, 995]);
    expect(topK(items, 0)).toEqual([]);
  });
});
