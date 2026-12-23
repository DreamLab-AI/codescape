import { describe, expect, it } from 'vitest';
import { buildModel } from '../graph';
import { ancestry, buildEstateMap, fileRadius, nodeAt, placeAt, placeLinks, type EstateMap } from '../map/estateMap';
import { enclose, pack, type Circle } from '../map/pack';
import type { CodeEdge, Lang } from '../protocol';
import { edge, estate, node } from './fixtures';

const rand = (seed: number) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const gap = (a: Circle, b: Circle) => Math.hypot(a.x - b.x, a.y - b.y) - a.r - b.r;

describe('pack', () => {
  it('leaves no overlap and stays compact', () => {
    const r = rand(5);
    for (const n of [1, 2, 3, 4, 17, 400]) {
      const cs: Circle[] = Array.from({ length: n }, () => ({ x: 9, y: 9, r: 1 + 30 * r() ** 4 })).sort((a, b) => b.r - a.r);
      pack(cs);
      let closest = Infinity;
      for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) closest = Math.min(closest, gap(cs[i], cs[j]));
      expect(closest).toBeGreaterThan(-1e-3);
      const round = enclose(cs);
      for (const c of cs) expect(Math.hypot(c.x - round.x, c.y - round.y) + c.r).toBeLessThanOrEqual(round.r + 1e-6);
      const filled = cs.reduce((s, c) => s + c.r * c.r, 0) / round.r ** 2;
      if (n > 10) expect(filled).toBeGreaterThan(0.55);
    }
  });

  it('grows sideways when asked', () => {
    const cs: Circle[] = Array.from({ length: 200 }, () => ({ x: 0, y: 0, r: 1 }));
    pack(cs, 2);
    const span = (k: 'x' | 'y') => Math.max(...cs.map((c) => c[k])) - Math.min(...cs.map((c) => c[k]));
    expect(span('x') / span('y')).toBeGreaterThan(1.5);
  });
});

const FILES: [string, number, Lang?][] = [
  ['app/src/ui/a.ts', 400, 'type_script'],
  ['app/src/ui/b.ts', 100, 'type_script'],
  ['app/src/core/c.rs', 900],
  ['app/src/core/d.rs', 25],
  ['app/web/deep/down/e.ts', 60, 'type_script'],
  ['app/web/deep/down/f.min.js', 3, 'java_script'],
  ['lib/src/g.rs', 200],
  ['lib/h.rs', 50],
  ['README', 10, 'other'],
];
const build = (files = FILES, edges: CodeEdge[] = [], foreign: number[] = []) => {
  const model = buildModel(estate(files, edges));
  return { model, map: buildEstateMap(model, new Set(foreign.map((id) => model.index.get(id)!))) };
};
const at = (m: EstateMap, path: string) => m.places[m.byPath.get(path)!];

describe('buildEstateMap', () => {
  it('nests folders, joins single chains and adds up sizes', () => {
    const { map } = build(FILES, [], [105]);
    expect(map.places.filter((p) => p.depth === 0).map((p) => p.path).sort()).toEqual(['.', 'app', 'lib']);
    const app = at(map, 'app');
    expect([app.fileCount, app.lines, app.foreignLines]).toEqual([6, 1488, 3]);
    expect(app.langs).toEqual([['rust', 925], ['type_script', 560]]);
    expect(app.children.map((k) => map.places[k].name)).toEqual(['src', 'web/deep/down']);
    expect(map.byPath.get('app/web')).toBe(map.byPath.get('app/web/deep/down'));
    expect(ancestry(map, map.byPath.get('app/src/ui')!).map((k) => map.places[k].path)).toEqual(['app', 'app/src', 'app/src/ui']);
  });

  it('keeps everything inside its folder and apart from its neighbours', () => {
    const r = rand(11);
    const many: [string, number][] = Array.from({ length: 600 }, (_, i) => [`r${i % 5}/d${i % 7}/${i % 3 ? `s${i % 4}/` : ''}f${i}.rs`, Math.floor(10 + 3000 * r() ** 6)]);
    const { map, model } = build(many);
    for (const p of map.places) {
      const inner: Circle[] = [...p.children.map((k) => map.places[k]), ...p.files.map((i) => ({ x: map.pos[i * 3], y: map.pos[i * 3 + 1], r: map.radius[i] }))];
      inner.forEach((c, i) => {
        expect(gap(c, { ...p, r: 0 }) + 2 * c.r).toBeLessThanOrEqual(p.r + 1e-2);
        for (let j = 0; j < i; j++) expect(gap(c, inner[j])).toBeGreaterThan(-1e-2);
      });
    }
    const tops = map.places.filter((p) => p.depth === 0);
    tops.forEach((a, i) => tops.slice(0, i).forEach((b) => expect(gap(a, b)).toBeGreaterThan(0)));
    expect(map.files.length).toBe(600);
    expect(model.n).toBe(605);
  });

  it('gives area to length, and does not stir while a file is edited', () => {
    expect((fileRadius(4000) / fileRadius(1000)) ** 2).toBeCloseTo(4, 0);
    const edited = FILES.map(([p, s, l]): [string, number, Lang?] => [p, p.endsWith('c.rs') ? s + 9 : s, l]);
    expect([...build(edited).map.pos]).toEqual([...build().map.pos]);
    expect([...build([...FILES].reverse()).map.places.map((p) => p.x)].sort()).toEqual([...build().map.places.map((p) => p.x)].sort());
  });

  it('puts symbols in their file and outside packages among their users', () => {
    const snap = estate([['a/x.rs', 100], ['b/y.rs', 100]]);
    snap.nodes.push(...[1, 2, 3].map((k) => node(200 + k, 'l2', 100, { path: 'a/x.rs' })));
    snap.nodes.push(node(300, 'l2', 0, { path: null, kind: 'external' }));
    snap.edges.push(edge(100, 300, 'imports'), edge(101, 300, 'imports'));
    const model = buildModel(snap);
    const map = buildEstateMap(model, new Set());
    const p = (id: number) => ({ x: map.pos[model.index.get(id)! * 3], y: map.pos[model.index.get(id)! * 3 + 1], r: map.radius[model.index.get(id)!] });
    for (const k of [201, 202, 203]) {
      expect(gap(p(k), { ...p(100), r: 0 }) + 2 * p(k).r).toBeLessThanOrEqual(p(100).r);
      expect(p(k).r).toBeGreaterThan(0);
    }
    expect(p(300).x).toBeCloseTo((p(100).x + p(101).x) / 2, 3);
  });

  it('finds the innermost folder under a point', () => {
    const { map, model } = build();
    const a = model.index.get(100)!;
    expect(map.places[placeAt(map, map.pos[a * 3], map.pos[a * 3 + 1])].path).toBe('app/src/ui');
    expect(placeAt(map, 1e6, 0)).toBe(-1);
  });

  it('finds the file under a point, and the symbol once the file is open', () => {
    const snap = estate([['a/x.rs', 400], ['a/y.rs', 100]]);
    snap.nodes.push(node(200, 'l2', 100, { path: 'a/x.rs' }));
    const model = buildModel(snap);
    const map = buildEstateMap(model, new Set());
    const [x, sym] = [100, 200].map((id) => model.index.get(id)!);
    const at = (seen = true, open = true) => nodeAt(map, map.pos[sym * 3], map.pos[sym * 3 + 1], () => seen, () => open);
    expect([at(), at(true, false), at(false)]).toEqual([sym, x, -1]);
    expect(nodeAt(map, 1e6, 0, () => true, () => true)).toBe(-1);
  });
});

describe('placeLinks', () => {
  // a.ts → c.rs, b.ts → c.rs, c.rs → e.ts, e.ts → g.rs, a.ts → b.ts
  const links = [edge(100, 102, 'imports'), edge(101, 102, 'imports'), edge(102, 104, 'imports'), edge(104, 106, 'imports'), edge(100, 101, 'imports')];
  const named = (path: string | null) => {
    const { map, model } = build(FILES, links);
    return placeLinks(map, model, path === null ? -1 : map.byPath.get(path)!).map((l) => `${map.places[l.from].path} ${l.count} ${map.places[l.to].path}`);
  };
  it('shows the level you are at, and what crosses its edge', () => {
    expect(named(null)).toEqual(['app 1 lib']);
    expect(named('app').sort()).toEqual(['app 1 lib', 'app/src 1 app/web/deep/down']);
    expect(named('app/src').sort()).toEqual(['app/src 1 app/web/deep/down', 'app/src/ui 2 app/src/core']);
    expect(named('app/src/core').sort()).toEqual(['app/src/core 1 app/web/deep/down', 'app/src/ui 2 app/src/core']);
  });
});
