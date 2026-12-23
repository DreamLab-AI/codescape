/** What has to bring a new frame to a canvas that is only drawn on demand. */
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SceneContext } from '../scene/context';
import { FrameState } from '../scene/frameState';
import { FrameDriver } from '../scene/Scene';
import { createStore, initialState, installStore, type Store } from '../store';
import { createNodeBuffers, type NodeBuffers } from '../protocol';
import type { Session } from '../session';

const r3f = vi.hoisted(() => ({ frames: [] as ((state: unknown, dt: number) => void)[], three: {} as Record<string, unknown> }));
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
const show = (el: ReactElement) => act(async () => root.render(<SceneContext.Provider value={{ session: session as unknown as Session, frame }}>{el}</SceneContext.Provider>));

describe('the frame driver asks for a frame', () => {
  it('when a lost WebGL context comes back, which starts blank', async () => {
    await show(<FrameDriver />);
    invalidate.mockClear();
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(invalidate).toHaveBeenCalled();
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
