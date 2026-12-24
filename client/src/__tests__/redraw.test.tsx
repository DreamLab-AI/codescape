/** What has to bring a new frame to a canvas that is only drawn on demand. */
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SceneContext } from '../scene/context';
import { Edges } from '../scene/Edges';
import { FrameState } from '../scene/frameState';
import { Hulls } from '../scene/Hulls';
import { edge, estate } from './fixtures';
import { Presence } from '../scene/Presence';
import { FrameDriver, renderer } from '../scene/Scene';
import { createStore, initialState, installStore, type Store } from '../store';
import { createNodeBuffers, type NodeBuffers } from '../protocol';
import type { Session } from '../session';

const r3f = vi.hoisted(() => ({ frames: [] as ((state: unknown, dt: number) => void)[], three: {} as Record<string, unknown> }));
const drawnShapes = vi.hoisted(() => ({ ribbonSteps: 0, hulls: [] as number[] }));
vi.mock('../scene/ribbon', async (original) => ({
  ...(await original<typeof import('../scene/ribbon')>()),
  setRibbonStep: () => void drawnShapes.ribbonSteps++,
}));
vi.mock('three/examples/jsm/geometries/ConvexGeometry.js', async () => {
  const three = await import('three');
  return {
    ConvexGeometry: class extends three.BufferGeometry {
      constructor(points: unknown[]) {
        super();
        drawnShapes.hulls.push(points.length);
      }
    },
  };
});
vi.mock('@react-three/drei', () => ({ Html: () => null, OrbitControls: () => null }));
vi.mock('@react-three/fiber', () => ({
  Canvas: () => null,
  useFrame: (fn: (state: unknown, dt: number) => void) => void r3f.frames.push(fn),
  useThree: () => r3f.three,
}));

let root: Root;
let host: HTMLElement;
let store: Store;
let invalidate: ReturnType<typeof vi.fn<() => void>>;
let canvas: HTMLCanvasElement;
let session: { store: Store; onFrame: (() => void) | null; pipeline: { buffers: NodeBuffers }; sceneRadius: number };
let frame: FrameState;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined); // three's elements in a DOM renderer
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  store = createStore(initialState({ demo: false, server: 'x', self: 'me' }));
  installStore(store);
  invalidate = vi.fn<() => void>();
  canvas = document.createElement('canvas');
  r3f.frames = [];
  r3f.three = { invalidate, gl: { domElement: canvas }, camera: new THREE.PerspectiveCamera(), size: { width: 800, height: 600 }, setDpr: vi.fn() };
  session = { store, onFrame: null, pipeline: { buffers: createNodeBuffers(4, false) }, sceneRadius: 400 };
  frame = new FrameState();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const show = (el: ReactElement) => act(async () => root.render(<SceneContext.Provider value={{ session: session as unknown as Session, frame, tags: new Map() }}>{el}</SceneContext.Provider>));

describe('the frame driver asks for a frame', () => {
  it('when a lost WebGL context comes back, which starts blank', async () => {
    await show(<FrameDriver />);
    invalidate.mockClear();
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(invalidate).toHaveBeenCalled();
  });
});

describe('a change of pixel ratio', () => {
  it('resizes the drawing buffer, though the window keeps its size', async () => {
    const media: { query: string; changed: () => void }[] = [];
    vi.stubGlobal('matchMedia', (query: string) => ({
      addEventListener: (_: string, changed: () => void) => void media.push({ query, changed }),
      removeEventListener: () => undefined,
    }));
    vi.stubGlobal('devicePixelRatio', 1);
    await show(<FrameDriver />);
    expect(media.at(-1)!.query).toBe('(resolution: 1dppx)');
    vi.stubGlobal('devicePixelRatio', 2);
    media.at(-1)!.changed();
    expect(r3f.three.setDpr).toHaveBeenCalledWith([1, 2]);
    // And watches for the next one.
    expect(media.at(-1)!.query).toBe('(resolution: 2dppx)');
  });
});

describe('a position frame on the map', () => {
  /** The scene at rest on the map, with four nodes drawn from the live buffers. */
  async function atRest(): Promise<NodeBuffers> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const live = session.pipeline.buffers;
    frame.map = {} as FrameState['map'];
    frame.heat = new Float32Array(4);
    frame.community = new Uint32Array(4);
    await show(<FrameDriver />);
    invalidate.mockClear();
    return live;
  }

  it('brings a frame when communities change, if they are what colours the map', async () => {
    const live = await atRest();
    store.dispatch({ type: 'colour_by', by: 'community' });
    invalidate.mockClear();
    live.community[2] = 7;
    session.onFrame!();
    expect(invalidate).toHaveBeenCalled();
  });

  it('is looked at later when it follows another too closely, or the last change is never drawn', async () => {
    const live = await atRest();
    session.onFrame!();
    live.heat[1] = 1;
    vi.advanceTimersByTime(100);
    session.onFrame!();
    expect(invalidate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(700);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('brings nothing for live heat while a replayed moment is shown', async () => {
    const live = await atRest();
    frame.replaying = true;
    live.heat[1] = 1;
    vi.advanceTimersByTime(1000);
    session.onFrame!();
    vi.advanceTimersByTime(2000);
    expect(invalidate).not.toHaveBeenCalled();
  });
});

/** Ten files in two communities, as the graph view holds them, at rest and seen from middle distance. */
function graphAtRest(): void {
  const snapshot = estate(Array.from({ length: 10 }, (_, i): [string, number] => [`src/f${i}.rs`, 10]));
  snapshot.edges.push(edge(100, 109, 'imports'));
  store.dispatch({ type: 'snapshot', snapshot });
  const model = store.getState().model!;
  const live = createNodeBuffers(model.n, false);
  model.ids.forEach((id, i) => {
    live.community[i] = id < 105 ? 1 : 2;
    live.positions.set([i * 7, (i * i) % 11, (i * 3) % 5], i * 3);
  });
  session.pipeline.buffers = live;
  frame.model = model;
  frame.n = model.n;
  frame.modelVersion = 0;
  frame.globalZoom = 0.5;
  frame.visible = new Uint8Array(model.n).fill(1);
  frame.weight = new Float32Array(model.n).fill(1);
  frame.display = live.positions.slice(0, model.n * 3);
  frame.smooth = frame.display;
}
const renderFrame = (seconds: number) => r3f.frames.forEach((f) => f({ size: { width: 800, height: 600 }, clock: { elapsedTime: seconds } }, 0.016));

describe('a graph layer that spares itself work', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    drawnShapes.ribbonSteps = 0;
    drawnShapes.hulls = [];
  });

  it('still draws the community ribbons for the last change before a rest', async () => {
    graphAtRest();
    await show(<Edges />);
    r3f.frames = r3f.frames.slice(-2);
    frame.version = 4;
    renderFrame(1);
    const first = drawnShapes.ribbonSteps;
    expect(first).toBeGreaterThan(0);
    // One change (a filter, say), one frame, and then nothing moves.
    frame.version = 5;
    renderFrame(1.5);
    expect(drawnShapes.ribbonSteps).toBeGreaterThan(first);
  });

  it('asks for the frame in which changed hulls are rebuilt', async () => {
    graphAtRest();
    await show(<Hulls />);
    frame.version = 1;
    renderFrame(5);
    const first = drawnShapes.hulls.length;
    expect(first).toBeGreaterThan(0);
    frame.version = 2;
    renderFrame(5.2); // too soon to rebuild
    expect(drawnShapes.hulls).toHaveLength(first);
    vi.advanceTimersByTime(1000);
    expect(invalidate).toHaveBeenCalledTimes(1);
    renderFrame(6.2);
    expect(drawnShapes.hulls.length).toBeGreaterThan(first);
    // And then the scene rests.
    invalidate.mockClear();
    vi.advanceTimersByTime(5000);
    expect(invalidate).not.toHaveBeenCalled();
  });
});

describe('the graph view at rest', () => {
  it('has measured the layout where it ended up, not where it was on the way', () => {
    store.dispatch({ type: 'view', mode: 'graph' });
    graphAtRest();
    const model = store.getState().model!;
    const live = session.pipeline.buffers;
    const fresh = new FrameState();
    const camera = new THREE.PerspectiveCamera();
    camera.position.set(0, 0, 500);
    const step = () => fresh.update(store.getState(), live, camera, 600, 0.05, new THREE.Vector3());
    step();
    const near = fresh.extent;
    for (let i = 0; i < model.n * 3; i++) live.positions[i] *= 10;
    live.header[0]++; // a frame has brought the new layout
    let frames = 0;
    do step();
    while (fresh.animating && ++frames < 500);
    expect(fresh.animating).toBe(false);
    expect(fresh.extent).toBeGreaterThan(near * 9.5);
  });
});

describe('an actor that idles', () => {
  it('fades on a scene that is otherwise at rest', async () => {
    vi.useFakeTimers();
    store.dispatch({ type: 'server', event: { type: 'presence', actor: 1, actor_label: 'me', actor_kind: 'human', kind: 'focus', node_ids: [100], paths: [], text: null, ts_ms: Date.now() }, nowMs: Date.now() });
    await show(<Presence />);
    // In full for two minutes: nothing to draw.
    invalidate.mockClear();
    await act(async () => void vi.advanceTimersByTime(60_000));
    expect(invalidate).not.toHaveBeenCalled();
    await act(async () => void vi.advanceTimersByTime(120_000));
    expect(invalidate).toHaveBeenCalled();
  });
});

describe('a trail', () => {
  it('fades segment by segment while its owner is still shown in full', async () => {
    vi.useFakeTimers();
    for (const id of [100, 101]) store.dispatch({ type: 'server', event: { type: 'presence', actor: 1, actor_label: 'me', actor_kind: 'human', kind: 'focus', node_ids: [id], paths: [], text: null, ts_ms: Date.now() }, nowMs: Date.now() });
    await show(<Presence />);
    invalidate.mockClear();
    await act(async () => void vi.advanceTimersByTime(10_000));
    expect(invalidate).toHaveBeenCalled();
  });
});

describe('the low-latency canvas', () => {
  const asked = (search: string): WebGLContextAttributes => {
    window.history.replaceState(null, '', `/${search}`);
    const getContext = vi.fn((_: string, attributes: WebGLContextAttributes) => (attributes ? null : null));
    const el = document.createElement('canvas');
    el.getContext = getContext as unknown as typeof el.getContext;
    expect(() => renderer({ canvas: el })).toThrow(); // jsdom has no WebGL
    return getContext.mock.calls[0][1];
  };

  it('keeps its drawing buffer, or it may be shown cleared', () => {
    expect(asked('')).toMatchObject({ desynchronized: true, preserveDrawingBuffer: true });
  });
  it('is an ordinary one with ?sync=1', () => {
    expect(asked('?sync=1')).toMatchObject({ desynchronized: false, preserveDrawingBuffer: false });
  });
});
