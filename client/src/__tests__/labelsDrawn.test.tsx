/** What Labels.tsx actually draws, against name tags and panels, without WebGL. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { panelRects } from '../scene/mapView';

const rig = vi.hoisted(() => ({ frameCb: null as null | ((s: unknown) => void), three: null as unknown, scene: null as unknown, model: null as unknown }));
vi.mock('@react-three/fiber', () => ({ useFrame: (cb: (s: unknown) => void) => (rig.frameCb = cb), useThree: () => rig.three }));
vi.mock('../scene/context', () => ({ useScene: () => rig.scene }));
vi.mock('../store', async (load) => ({ ...(await load<typeof import('../store')>()), useCs: (f: (s: unknown) => unknown) => f({ model: rig.model, actors: {}, work: null, timeline: { mode: 'live', t: null } }) }));

const { Labels } = await import('../scene/Labels');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Box = { left: number; top: number; right: number; bottom: number };
const W = 800;
const H = 600;
const rect = (el: Element, b: Box) => (el.getBoundingClientRect = () => ({ ...b, width: b.right - b.left, height: b.bottom - b.top }) as DOMRect);
const over = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

/** A screen full of nodes, one world unit to a pixel at depth 0. */
async function scene() {
  const camera = new THREE.PerspectiveCamera(50, W / H, 1, 5000);
  camera.position.z = H / 2 / Math.tan((25 * Math.PI) / 180);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  const points: [number, number][] = [];
  for (let y = 40; y < H - 20; y += 20) for (let x = 40; x < W - 20; x += 60) points.push([x, y]);
  const n = points.length;
  const display = new Float32Array(points.flatMap(([x, y]) => [x - W / 2, H / 2 - y, 0]));
  const model = { index: new Map(points.map((_, i) => [i + 1, i])), ids: points.map((_, i) => i + 1), tier: new Array(n).fill(1), importance: new Array(n).fill(0.5), snapshot: { nodes: points.map((_, i) => ({ label: `n${i}` })) } };
  const frame = { model, map: null, display, weight: new Float32Array(n).fill(1), alpha: new Float32Array(n).fill(1), flags: new Uint8Array(n), drawn: Uint32Array.from(points.keys()), drawnCount: n, version: 1, hoverPlace: -1, selectedIndex: -1, hoverIndex: -1 };
  const tags = new Map<number, HTMLDivElement>();
  rig.model = model;
  rig.scene = { session: { pipeline: { buffers: { centrality: new Float32Array(n) } } }, frame, tags };
  const invalidate = vi.fn();
  rig.three = { size: { width: W, height: H }, camera, invalidate };
  const geometries: THREE.InstancedBufferGeometry[] = [];
  const set = THREE.InstancedBufferGeometry.prototype.setAttribute;
  vi.spyOn(THREE.InstancedBufferGeometry.prototype, 'setAttribute').mockImplementation(function (this: THREE.InstancedBufferGeometry, ...a: Parameters<typeof set>) {
    if (!geometries.includes(this)) geometries.push(this);
    return set.apply(this, a);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const host = document.body.appendChild(document.createElement('div'));
  await act(async () => createRoot(host).render(<Labels />));
  const canvas = document.createElement('canvas');
  rect(canvas, { left: 0, top: 0, right: W, bottom: H });
  const draw = () => rig.frameCb!({ gl: { domElement: canvas } });
  /** A box round each glyph drawn. */
  const glyphs = (): Box[] => {
    const g = geometries[0];
    const a = g.getAttribute('aAnchor').array;
    const q = g.getAttribute('aGlyph').array;
    const px = g.getAttribute('aPx').array;
    return Array.from({ length: g.instanceCount }, (_, i) => {
      const x = a[i * 3] + W / 2 + q[i * 4];
      const y = H / 2 - a[i * 3 + 1] - q[i * 4 + 1];
      return { left: x, right: x + q[i * 4 + 2], top: y - px[i] / 2, bottom: y + px[i] / 2 };
    });
  };
  return { frame, tags, draw, glyphs, invalidate };
}

describe('labels as drawn', () => {
  it('leave the name tags clear', async () => {
    const s = await scene();
    const tag = document.body.appendChild(document.createElement('div'));
    Object.defineProperties(tag, { offsetWidth: { value: 220 }, offsetHeight: { value: 40 } });
    const node = s.frame.model.ids[Math.floor(s.frame.model.ids.length / 2)];
    s.tags.set(node, tag);
    s.draw();
    const at = s.frame.model.index.get(node)! * 3;
    const [dx, dy] = tag.style.transform.match(/-?\d+/g)!.map(Number);
    const x = s.frame.display[at] + W / 2 + dx;
    const bottom = H / 2 - s.frame.display[at + 1] - 34 + dy;
    const box = { left: x - 110, right: x + 110, top: bottom - 40, bottom };
    expect(s.glyphs().length).toBeGreaterThan(0);
    expect(s.glyphs().filter((g) => over(g, box))).toEqual([]);
  });

  it('get out from under a panel that opens later', async () => {
    const s = await scene();
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    // One panel is there from the start.
    const first = document.body.appendChild(document.createElement('div'));
    first.className = 'cs-panel';
    rect(first, { left: 0, top: 0, right: 80, bottom: 80 });
    s.draw();
    const box = { left: 200, top: 150, right: 600, bottom: 450 };
    expect(s.glyphs().some((g) => over(g, box))).toBe(true);
    const panel = document.body.appendChild(document.createElement('div'));
    panel.className = 'cs-panel';
    rect(panel, box);
    now += 1000;
    s.frame.version++;
    // In the graph view the choice among all nodes is made every third frame.
    for (let i = 0; i < 3; i++) s.draw();
    expect(s.glyphs().filter((g) => over(g, box))).toEqual([]);
  });

  it('ask for a frame when a panel opens or closes while the scene is at rest, and for no other reason', async () => {
    const s = await scene();
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    s.draw();
    s.invalidate.mockClear();
    const change = async (f: () => void) => {
      s.invalidate.mockClear();
      now += 1000;
      await act(async () => f());
      return s.invalidate.mock.calls.length;
    };
    const box = { left: 200, top: 150, right: 600, bottom: 450 };
    const panel = document.createElement('div');
    panel.className = 'cs-panel';
    rect(panel, box);
    expect(await change(() => document.body.append(panel))).toBe(1);
    now += 1000;
    s.draw();
    expect(s.glyphs().filter((g) => over(g, box))).toEqual([]);
    expect(await change(() => panel.append('text'))).toBe(0);
    expect(await change(() => panel.remove())).toBe(1);
  });
});

describe('panel boxes', () => {
  it('count the sheet and not what scrolls inside it, and each panel where there is no sheet', () => {
    document.body.innerHTML = '<div class="cs-side"><div class="cs-panel"></div></div>';
    const canvas = document.body.appendChild(document.createElement('canvas'));
    const side = document.querySelector('.cs-side')!;
    const panel = document.querySelector('.cs-panel')!;
    rect(canvas, { left: 0, top: 0, right: W, bottom: H });
    rect(side, { left: 10, top: 400, right: 380, bottom: 700 });
    rect(panel, { left: 10, top: 400, right: 380, bottom: 1200 });
    expect(panelRects(canvas)).toEqual([{ left: 10, top: 400, right: 380, bottom: 700 }]);
    rect(side, { left: 0, top: 0, right: 0, bottom: 0 });
    expect(panelRects(canvas)).toEqual([{ left: 10, top: 400, right: 380, bottom: 1200 }]);
  });
});
