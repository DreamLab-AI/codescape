/** The map as it is drawn, pointed at and read in the panels. */
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FOREIGN_RGB, langRgb, short } from '../colours';
import type { Estate } from '../net/api';
import { currentOrigins, mapLinks, mapOf } from '../map/estate';
import { fileLinks } from '../map/fileLinks';
import { FramePipeline } from '../net/FramePipeline';
import type { GraphSnapshot, ServerEvent } from '../protocol';
import { mapBox } from '../scene/Camera';
import { FLAG_SELECTED, FrameState } from '../scene/frameState';
import { selectLabels } from '../scene/labelSelect';
import { mapLabels } from '../scene/mapLabels';
import { clearBend } from '../scene/MapLinks';
import { fitBox, freeArea, groundPoint, pxPerUnit } from '../scene/mapView';
import { FrameRate, heatChanged, sceneChanged } from '../scene/redraw';
import { initialState, reduce, type Action, type CsState } from '../store';
import { Hud } from '../ui/Hud';
import { Nothing } from '../ui/Nothing';
import { Inspector } from '../ui/Inspector';
import { Legend } from '../ui/Legend';
import { PlacePanel } from '../ui/PlacePanel';
import { Repos } from '../ui/Repos';
import { edge, estate, node } from './fixtures';
import { flush, hello, live, type Live } from './live';

/** app/src: a.rs (100, two symbols) → lib/b.ts (101); app/vendor/v.js (102) is vendored; `axios` (300) from outside. */
function snapshot(): GraphSnapshot {
  const s = estate([['app/src/a.rs', 900], ['lib/b.ts', 400, 'type_script'], ['app/vendor/v.js', 5000, 'java_script']], [edge(100, 101, 'imports'), edge(100, 300, 'imports')]);
  s.nodes.push(node(200, 'l2', 100, { path: 'app/src/a.rs' }), node(201, 'l2', 100, { path: 'app/src/a.rs' }), node(300, 'l2', 0, { path: 'axios', label: 'axios', kind: 'external' }));
  s.edges.push(edge(200, 201));
  return s;
}
const ESTATE: Estate = { revision: 1, repositories: ['app', 'lib'], links: [{ from: 'app', to: 'lib', uses: [{ by: 'app-core', package: 'lib-b' }] }], origins: { 102: 'vendored' } };
const state = (...actions: Action[]): CsState => {
  const s = [{ type: 'snapshot', snapshot: snapshot() } as Action, { type: 'estate', estate: ESTATE } as Action, ...actions].reduce(reduce, initialState({ demo: false, server: 'x', self: 'me' }));
  return s;
};

const SIZE = { w: 1600, h: 1000 };
function camera(x: number, y: number, z: number): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(50, SIZE.w / SIZE.h, 0.01, 1e5);
  c.position.set(x, y, z);
  c.updateMatrixWorld();
  return c;
}
/** One frame of the scene, settled, and who is in it. */
function drawn(s: CsState, cam?: THREE.PerspectiveCamera, frame = new FrameState()) {
  const pipe = new FramePipeline(() => undefined);
  pipe.setModel(s.model!);
  const b = mapOf(s)!.bounds;
  const c = cam ?? camera(b.x, b.y, b.r * 20);
  const step = () => frame.update(s, pipe.buffers, c, SIZE.h, 0.05, new THREE.Vector3());
  for (let k = 0; k < 60; k++) step();
  const ids = () => [...frame.drawn.subarray(0, frame.drawnCount)].map((i) => s.model!.ids[i]);
  return { frame, step, ids, pipe };
}

describe('what is drawn on the map', () => {
  it('is every file from afar, and the symbols of one seen close', () => {
    const s = state();
    expect(drawn(s).ids().sort()).toEqual([100, 101, 102]);
    const m = mapOf(s)!;
    const a = s.model!.index.get(100)!;
    const near = drawn(s, camera(m.pos[a * 3], m.pos[a * 3 + 1], m.radius[a] * 4)).ids();
    expect(near).toEqual(expect.arrayContaining([100, 200, 201]));
    // Painted in order: a file before what is in it.
    expect(near.indexOf(100)).toBeLessThan(near.indexOf(200));
    // What is off the screen costs nothing.
    expect(drawn(s, camera(1e4, 0, 10)).ids()).toEqual([]);
  });

  it('is not worked out again while nothing moves', () => {
    const { step, frame, pipe } = drawn(state());
    expect(step()).toBe(false);
    expect(frame.animating).toBe(false);
    pipe.buffers.heat[1] = 1;
    expect(heatChanged(frame.heat, pipe.buffers.heat)).toBe(true);
  });

  it('keeps library files apart by colour, and hides them on request', () => {
    const s = state();
    const { frame } = drawn(s);
    const colour = (id: number) => frame.nodeColour(s.model!.index.get(id)!, 1);
    expect(colour(102)).toEqual(FOREIGN_RGB);
    expect(colour(100)).toEqual(langRgb('rust'));
    expect(drawn(state({ type: 'filter', patch: { hideForeign: true } })).ids().sort()).toEqual([100, 101]);
  });

  it('dims what is outside the chosen folder, and follows a chosen file to its links', () => {
    const s = state({ type: 'place', path: 'lib' });
    const { frame } = drawn(s);
    const alpha = (id: number) => frame.alpha[s.model!.index.get(id)!];
    expect(alpha(101)).toBe(1);
    expect(alpha(100)).toBeLessThan(0.5);
    const t = state({ type: 'select', id: 100 });
    const f = drawn(t);
    const i = (id: number) => t.model!.index.get(id)!;
    expect(f.frame.flags[i(100)] & FLAG_SELECTED).toBeTruthy();
    expect([f.frame.alpha[i(101)], f.frame.alpha[i(102)]]).toEqual([1, expect.closeTo(0.3)]);
    expect(fileLinks(t.model!, i(100))).toEqual({ uses: [i(101)], usedBy: [] });
    expect(fileLinks(t.model!, i(101))).toEqual({ uses: [], usedBy: [i(100)] });
  });

  it('gives way to the graph and back without gliding across', () => {
    const s = state();
    const { frame, pipe } = drawn(s);
    pipe.buffers.positions.fill(7);
    const step = (v: CsState) => frame.update(v, pipe.buffers, camera(0, 0, 100), SIZE.h, 0.016, new THREE.Vector3());
    step(reduce(s, { type: 'view', mode: 'graph' }));
    expect(frame.map).toBeNull();
    expect(frame.smooth[0]).toBe(7);
    step(s);
    expect(frame.smooth[3]).toBe(mapOf(s)!.pos[3]);
  });
});

describe('choosing a folder', () => {
  it('takes the place of a chosen node, and the other way round', () => {
    let s = state({ type: 'select', id: 100 }, { type: 'place', path: 'app/src', fly: true });
    expect([s.selection, s.place, s.cameraCue.kind]).toEqual([null, 'app/src', 'focus']);
    s = reduce(s, { type: 'back' });
    expect([s.selection, s.place]).toEqual([100, null]);
    s = reduce(reduce(s, { type: 'place', path: 'lib' }), { type: 'select', id: null });
    expect([s.selection, s.place]).toEqual([null, null]);
  });
});

describe('getting back to the whole map', () => {
  const cue = (s: CsState) => [s.cameraCue.kind, s.cameraCue.n];
  it('is one press of Map, even when the map is already shown', () => {
    const s = state({ type: 'place', path: 'lib', fly: true });
    const t = reduce(s, { type: 'view', mode: 'map' });
    expect(t.place).toBeNull();
    expect(cue(t)).toEqual(['overview', s.cameraCue.n + 1]);
  });
});

describe('the map as things change', () => {
  it('is redrawn for whatever the scene shows of the state', () => {
    const s = state();
    for (const key of ['estate', 'actors', 'presence', 'timeline', 'model', 'place', 'selection', 'highlight', 'filter'] as const) {
      expect(sceneChanged(s, { ...s, [key]: {} } as CsState), key).toBe(true);
    }
    const drawn = new Float32Array([0, 0]);
    expect([heatChanged(drawn, [0.02, 0]), heatChanged(drawn, [0, 0.05])]).toEqual([false, true]);
  });

  it('is worked out again when a file grows, and not when only its importance moves', () => {
    const s = state();
    const before = mapOf(s)!;
    const node100 = (patch: object) => ({ ...s, model: { ...s.model!, snapshot: { ...s.model!.snapshot, nodes: s.model!.snapshot.nodes.map((n) => (n.id === 100 ? { ...n, ...patch } : n)) } } }) as CsState;
    expect(mapOf(node100({ importance: 0.5 }))).toBe(before);
    const grown = mapOf(node100({ size: 9000 }))!;
    expect(grown).not.toBe(before);
    expect(grown.radius[s.model!.index.get(100)!]).toBeGreaterThan(before.radius[s.model!.index.get(100)!]);
  });

  it('lets a symbol follow its file in whose work it is', () => {
    const s = state({ type: 'estate', estate: { ...ESTATE, origins: { 100: 'generated' } } });
    expect([100, 200, 201, 101].map((id) => currentOrigins(s).get(s.model!.index.get(id)!))).toEqual(['generated', 'generated', 'generated', undefined]);
  });
});

describe('links on the map', () => {
  it('are the manifests between repositories, and imports inside one', () => {
    const s = state();
    const m = mapOf(s)!;
    const text = (e: Estate | null, at: string | null) => mapLinks(m, s.model!, e, at === null ? -1 : m.byPath.get(at)!).map((l) => `${m.places[l.from].path} ${l.kind} ${m.places[l.to].path}`);
    expect(text(ESTATE, null)).toEqual(['app package lib']);
    // The imports would show a link that no manifest backs.
    expect(text({ ...ESTATE, links: [] }, null)).toEqual([]);
    // One repository, or an older server: its folders and what they import.
    expect(text({ ...ESTATE, repositories: [], links: [] }, null)).toEqual(['app import lib']);
    expect(text(null, null)).toEqual(['app import lib']);
    expect(text(ESTATE, 'app/src')).toEqual(['app/src import lib']);
    // Round one repository: only the dependencies that touch it.
    const more: Estate = { ...ESTATE, links: [...ESTATE.links, { from: 'lib', to: 'app', uses: [{ by: 'lib-b', package: 'app-core' }] }] };
    expect(text(more, null)).toEqual(['app package lib', 'lib package app']);
    const third = { ...ESTATE, repositories: ['app', 'lib', 'axios'] };
    expect(mapLinks(m, s.model!, third, m.byPath.get('app/vendor')!).filter((l) => l.kind === 'package')).toEqual([]);
  });

  it('go round a disc that is in the way', () => {
    const [a, b] = [{ x: 0, y: 0, r: 1 }, { x: 10, y: 0, r: 1 }];
    expect(clearBend(a, b, [])).toBe(0.16);
    expect(clearBend(a, b, [{ x: 5, y: 1.5, r: 1.6 }])).toBeLessThan(0);
  });
});

describe('names on the map', () => {
  const labels = (s: CsState, scale: number) => {
    const { frame } = drawn(s);
    return mapLabels({ ...frame, model: s.model!, map: mapOf(s)! } as Parameters<typeof mapLabels>[0], () => scale, (t, px) => t.length * px * 0.5);
  };
  it('always give every repository with its size', () => {
    const text = new Set(labels(state(), 0.01).map((l) => l.text));
    expect(text).toEqual(new Set(['app', '5,900 lines · 2 files', 'lib', '400 lines · 1 file']));
  });
  it('add folders and files as they grow', () => {
    const text = labels(state(), 3).map((l) => l.text);
    expect(text).toEqual(expect.arrayContaining(['src', 'vendor', 'a.rs', 'b.ts']));
  });
  it('place a name once, with its second line where it went', () => {
    const at = (index: number, y: number, extra: object) => ({ index, x: 100, y, w: 60, h: 20, score: 1, ...extra });
    const opt = { max: 9, width: 500, height: 500 };
    const both = [at(1, 100, { group: 'a', h: 36 }), at(2, 100, { after: 'a', h: 14 }), at(3, 300, { group: 'a', h: 36 }), at(4, 300, { after: 'a', h: 14 })];
    const placed = (c: Parameters<typeof selectLabels>[0]) => selectLabels(c, opt).map((p) => p.index);
    expect(placed(both)).toEqual([1, 2]);
    expect(placed([at(0, 100, { score: 9 }), ...both])).toEqual([0, 3, 4]);
  });
});

describe('the overview', () => {
  it('fits every repository between the panels', () => {
    const panels = [
      { left: 14, top: 14, right: 284, bottom: 680 },
      { left: 1266, top: 590, right: 1586, bottom: 986 },
      { left: 520, top: 14, right: 1080, bottom: 54 },
      { left: 14, top: 936, right: 1138, bottom: 982 },
    ];
    const free = freeArea(SIZE, panels);
    expect(free).toEqual({ left: 284, top: 54, right: 1266, bottom: 936 });
    const box = mapBox(mapOf(state())!);
    const v = fitBox(box, 50, SIZE, free);
    const cam = camera(v.x, v.y, v.distance);
    for (const [x, y] of [[box.left, box.top], [box.right, box.bottom]]) {
      const p = new THREE.Vector3(x, y, 0).project(cam);
      const [px, py] = [((p.x + 1) / 2) * SIZE.w, ((1 - p.y) / 2) * SIZE.h];
      expect(px).toBeGreaterThanOrEqual(free.left);
      expect(px).toBeLessThanOrEqual(free.right);
      expect(py).toBeGreaterThanOrEqual(free.top);
      expect(py).toBeLessThanOrEqual(free.bottom);
      const back = groundPoint(cam, px / SIZE.w, py / SIZE.h)!;
      expect(back.x).toBeCloseTo(x, 3);
      expect(back.y).toBeCloseTo(y, 3);
    }
    expect(pxPerUnit(cam, SIZE.h, v.x, v.y)).toBeCloseTo((SIZE.h / 2 / Math.tan((25 * Math.PI) / 180)) / v.distance, 6);
  });
  it('uses the whole window when panels leave next to nothing', () => {
    expect(freeArea({ w: 500, h: 400 }, [{ left: 0, top: 0, right: 170, bottom: 300 }, { left: 280, top: 0, right: 450, bottom: 300 }])).toMatchObject({ left: 0, right: 500 });
  });
});

describe('drawing on demand', () => {
  it('is asked for by what the scene shows, not by the status panel', () => {
    const s = state();
    expect(sceneChanged(s, reduce(s, { type: 'hud', patch: { fps: 12 } }))).toBe(false);
    expect(sceneChanged(s, reduce(s, { type: 'place', path: 'lib' }))).toBe(true);
    expect(sceneChanged(s, reduce(s, { type: 'hover', id: 100 }))).toBe(true);
  });
  it('reports a rate while something moves, and rest after', () => {
    const r = new FrameRate();
    for (let t = 0; t <= 1000; t += 20) r.frame(t);
    expect(r.read(1010)).toBe(50);
    expect(r.read(2000)).toBe(0);
    r.frame(60_000); // the first frame after a rest is not one frame a minute
    expect(r.read(60_001)).toBe(0);
  });
});

describe('panels', () => {
  let l: Live;
  let root: Root;
  let host: HTMLElement;
  const answers = (url: string) => (url.startsWith('/api/graph/estate') ? ESTATE : undefined);
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    l.session.dispose();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const show = (el: ReactElement) => act(async () => root.render(el));
  const press = (text: string) => act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent!.includes(text))!.click());

  it('list directories, largest first, and never a package from outside', async () => {
    l = live('', answers);
    await l.landSnapshot(snapshot());
    await show(<Repos />);
    expect([...host.querySelectorAll('.cs-repo-name')].map((e) => e.textContent)).toEqual(['app', 'lib']);
    expect(host.textContent).toContain('Repositories 2/2');
    await press('lib');
    expect(l.session.store.getState()).toMatchObject({ place: 'lib', selection: null });
    // An agent at work shows on its repository.
    await act(async () => {
      l.events().open();
      l.events().message({ type: 'presence', actor: 9, actor_label: 'claude-aaaa', actor_kind: 'agent', kind: 'query', node_ids: [100], paths: [], text: null, ts_ms: Date.now(), agent: { action: 'edit' } });
    });
    expect(host.querySelector('.cs-here')?.getAttribute('title')).toBe('agent “\u2068claude-aaaa\u2069”');
  });

  it('say what a folder is, needs and holds', async () => {
    l = live('', answers);
    await l.landSnapshot(snapshot());
    l.session.store.dispatch({ type: 'place', path: 'app' });
    await show(<PlacePanel />);
    expect(host.textContent).toContain('5,900 lines · 2 files');
    expect(host.textContent).toContain('library or generated 5,000');
    expect(host.textContent).toContain('Depends on (1)');
    expect(host.textContent).toContain('lib-b');
    await press('vendor/');
    expect(l.session.store.getState().place).toBe('app/vendor');
    await press('v.js');
    expect(l.session.store.getState()).toMatchObject({ place: null, selection: 102 });
    await show(<Inspector session={l.session} />);
    expect(host.querySelector('.cs-origin')?.textContent).toBe('vendored');
    await press('app');
    expect(l.session.store.getState().place).toBe('app');
  });

  it('count own lines by language, and library files apart', async () => {
    l = live('', answers);
    await l.landSnapshot(snapshot());
    await show(<Legend />);
    expect([...host.querySelectorAll('.cs-lang')].map((e) => e.textContent)).toEqual(['Rust 900', 'TypeScript 400']);
    expect(host.querySelector('.cs-foreign')?.textContent).toContain('library and generated files 1');
    await act(async () => (host.querySelector('.cs-foreign input') as HTMLInputElement).click());
    expect(l.session.store.getState().filter.hideForeign).toBe(true);
    await show(<Hud session={l.session} />);
    expect(host.textContent).toContain('2 repositories · 3 files · 6,300 lines');
  });

  it('say so when there is nothing to map, rather than showing a blank screen', async () => {
    l = live();
    await l.landSnapshot(estate([], []));
    await show(<Nothing />);
    expect(host.textContent).toContain('Nothing to map');
    await act(async () => l.session.store.dispatch({ type: 'snapshot', snapshot: snapshot() }));
    expect(host.textContent).not.toContain('Nothing to map');
  });

  it('work with a server that does not know of estates', async () => {
    l = live();
    await l.landSnapshot(snapshot());
    expect(l.session.store.getState().estate).toBeNull();
    await show(<Repos />);
    expect([...host.querySelectorAll('.cs-repo-name')].map((e) => e.textContent)).toEqual(['app', 'lib']);
  });

  it('read the estate again once a run of edits is over', async () => {
    vi.useFakeTimers();
    l = live('', answers);
    l.events().open();
    l.events().message(hello({ repo: 'estate' }));
    await l.landSnapshot(snapshot());
    await flush();
    const asked = () => l.fetched.filter((u) => u.includes('/estate')).length;
    expect(asked()).toBe(1);
    for (const from of [1, 2, 3]) {
      l.events().message({ type: 'delta', from_revision: from, to_revision: from + 1, generated_at_ms: 1, changed_paths: [], added_nodes: [], changed_nodes: [], removed_nodes: [], added_edges: [], removed_edges: [] } as ServerEvent);
      vi.advanceTimersByTime(1000);
    }
    expect(asked()).toBe(1);
    vi.advanceTimersByTime(3000);
    await flush();
    expect(asked()).toBe(2);
  });
});

it('writes counts short', () => {
  expect([999, 9999, 43_712, 676_123, 1_690_585].map(short)).toEqual(['999', '9,999', '43.7k', '676k', '1.7M']);
});
