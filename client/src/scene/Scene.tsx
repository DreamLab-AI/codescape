/** The R3F canvas: frame driver (derived state first), then every layer. Drawn on demand (redraw.ts). */
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import type { Session } from '../session';
import { dispatch, useCs } from '../store';
import { CameraRig } from './Camera';
import { SceneContext, useScene } from './context';
import { Edges } from './Edges';
import { Folders } from './Folders';
import { FrameState } from './frameState';
import { Hulls } from './Hulls';
import { Labels } from './Labels';
import { MapLinks } from './MapLinks';
import { BG, Nodes } from './Nodes';
import { Presence } from './Presence';
import { WorkPath } from './WorkPath';
import { FrameRate, frameStale, sceneChanged, Throttle } from './redraw';

/** The device's pixel ratio, within these bounds. */
const DPR: [number, number] = [1, 2];
/** On the map, live frames only carry heat and communities: look for a visible change this often. */
const HEAT_MS = 700;

export function FrameDriver() {
  const { session, frame } = useScene();
  const { camera, size, gl, invalidate, setDpr } = useThree();
  const rate = useMemo(() => new FrameRate(), []);
  /** What the last frame was built from. */
  const built = useRef<{ model: FrameState['model']; map: FrameState['map'] }>({ model: null, map: null });

  useEffect(() => {
    let shown = session.store.getState();
    const unsub = session.store.subscribe(() => {
      const now = session.store.getState();
      if (sceneChanged(shown, now)) invalidate();
      shown = now;
    });
    // Spaced out, but never dropped: the last change of a burst has to be seen.
    const look = () => {
      if (!looked.ready(performance.now())) return;
      const s = session.store.getState();
      const byCommunity = s.colourBy === 'community' || s.filter.community !== null;
      if (frameStale(frame, session.pipeline.buffers, byCommunity)) invalidate();
    };
    const looked = new Throttle(HEAT_MS, look);
    session.onFrame = () => (frame.map ? look() : invalidate());
    const timer = setInterval(() => {
      const fps = rate.read(performance.now());
      if (fps !== session.store.getState().hud.fps) dispatch({ type: 'hud', patch: { fps } });
    }, 500);
    invalidate();
    return () => {
      unsub();
      looked.stop();
      session.onFrame = null;
      clearInterval(timer);
    };
  }, [session, frame, invalidate, rate]);

  // A restored context starts blank, and nothing else need ever ask for a frame.
  useEffect(() => {
    const el = gl.domElement;
    const redraw = () => invalidate();
    el.addEventListener('webglcontextrestored', redraw);
    return () => el.removeEventListener('webglcontextrestored', redraw);
  }, [gl, invalidate]);

  // Moving to another screen changes the pixel ratio without resizing anything.
  useEffect(() => {
    let media: MediaQueryList | undefined;
    const watch = () => {
      media = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`);
      media?.addEventListener('change', changed, { once: true });
    };
    const changed = () => {
      setDpr(DPR);
      watch();
    };
    watch();
    return () => media?.removeEventListener('change', changed);
  }, [setDpr]);

  // Negative priority: after the camera has moved (-2, -1) and before every layer, without
  // taking over rendering. The last frame of a movement must show where it ended.
  useFrame((state, dt) => {
    const controls = state.controls as unknown as { target?: THREE.Vector3 } | null;
    const target = controls?.target ?? frame.centre;
    frame.update(session.store.getState(), session.pipeline.buffers, camera as THREE.PerspectiveCamera, size.height, Math.min(dt, 0.05), target);
    session.sceneRadius = frame.sceneRadius;
    rate.frame(performance.now());
    // The camera runs before this, so it has not yet seen a new model or map.
    // Without another frame a repository that never moves is never brought into view.
    const unseen = built.current.model !== frame.model || built.current.map !== frame.map;
    built.current = { model: frame.model, map: frame.map };
    if (frame.animating || unseen) invalidate();
  }, -0.5);
  return null;
}

/**
 * A low-latency context: the browser may show it without a trip through its
 * compositor's queue, which here halved the cost of a frame. The screen may then
 * read the buffer at any time, so it is kept between frames: a cleared one would
 * flicker, and on demand there may be no next frame to cover it. `?sync=1` asks
 * for an ordinary context, should a driver tear.
 */
export function renderer(defaults: Record<string, unknown>): THREE.WebGLRenderer {
  const canvas = defaults.canvas as HTMLCanvasElement;
  const plain = new URLSearchParams(window.location.search).get('sync') === '1';
  const attributes: WebGLContextAttributes = { alpha: false, antialias: true, depth: true, stencil: false, powerPreference: 'high-performance', desynchronized: !plain, preserveDrawingBuffer: !plain };
  const context = canvas.getContext('webgl2', attributes) ?? undefined;
  return new THREE.WebGLRenderer({ ...defaults, canvas, ...attributes, context });
}

export function SceneView({ session }: { session: Session }) {
  const frame = useMemo(() => new FrameState(), []);
  const ctx = useMemo(() => ({ session, frame, tags: new Map<number, HTMLDivElement>() }), [session, frame]);
  const map = useCs((s) => s.view === 'map');
  return (
    <Canvas
      className="cs-canvas"
      dpr={DPR}
      gl={renderer as never}
      camera={{ fov: 50, near: 0.5, far: 20000, position: [0, 0, 1200] }}
      onCreated={({ gl, scene }) => {
        gl.setClearColor(BG, 1);
        scene.background = BG.clone();
      }}
      frameloop="demand"
    >
      <SceneContext.Provider value={ctx}>
        <FrameDriver />
        <CameraRig />
        {map ? (
          <>
            <Folders />
            <MapLinks />
          </>
        ) : (
          <>
            <Hulls />
            <Edges />
          </>
        )}
        <Nodes />
        <WorkPath />
        <Presence />
        <Labels />
      </SceneContext.Provider>
    </Canvas>
  );
}
