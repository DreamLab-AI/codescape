/**
 * The camera. On the map it looks straight down and the hand moves the map:
 * drag to pan, wheel to zoom where the pointer is, right-drag to tilt. In the
 * graph view it orbits. Focus and overview cues fly there; the overview fits
 * what there is into the part of the window the panels leave free.
 */
import { OrbitControls } from '@react-three/drei';
import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useRef, type ComponentRef } from 'react';
import * as THREE from 'three';
import { useSpacePilotMotion } from '../input/SpacePilotRig';
import { spacePilot } from '../input/spacePilot';
import { placeIndex } from '../map/estate';
import type { EstateMap } from '../map/estateMap';
import { dispatch, useCs } from '../store';
import { useScene } from './context';
import { selectTier, still } from './lod';
import type { Box } from './labelSelect';
import { fitBox, fitCircle, freeArea, panelRects } from './mapView';

interface View {
  position: THREE.Vector3;
  target: THREE.Vector3;
}
interface Flight {
  from: View;
  to: View;
  t: number;
}

const FLIGHT_S = 0.8;
/** A chosen file is brought to this radius, in px. */
const FILE_FOCUS_PX = 120;
/** From where the graph view is first seen. */
const GRAPH_VIEW = new THREE.Vector3(0.35, 0.45, 1).normalize();
/** Room above the top discs for their names, in px. */
const NAME_ROOM = 34;

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** The box round the top-level discs. */
export function mapBox(map: EstateMap): Box {
  const b = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (const p of map.places) {
    if (p.depth > 0) continue;
    b.left = Math.min(b.left, p.x - p.r);
    b.right = Math.max(b.right, p.x + p.r);
    b.top = Math.min(b.top, p.y - p.r);
    b.bottom = Math.max(b.bottom, p.y + p.r);
  }
  return Number.isFinite(b.left) ? b : { left: -1, top: -1, right: 1, bottom: 1 };
}

export function CameraRig() {
  const { session, frame } = useScene();
  const controls = useRef<ComponentRef<typeof OrbitControls> | null>(null);
  const { camera, size, gl, invalidate } = useThree();
  const flat = useCs((s) => s.view === 'map');
  const flight = useRef<Flight | null>(null);
  const tier = useRef(session.store.getState().currentTier);
  const doneCue = useRef(-1);
  /** The view the camera was last placed for: null before the first. */
  const placedFor = useRef<'map' | 'graph' | null>(null);
  /** Set while the overview is shown and nobody has moved: what it was fitted to. */
  const fitted = useRef<string | null>(null);
  const puck = useSpacePilotMotion();
  useEffect(() => {
    const device = spacePilot();
    device.onAxes = () => invalidate();
    return () => {
      device.onAxes = () => {};
    };
  }, [invalidate]);

  useEffect(() => {
    const c = controls.current;
    if (!c) return;
    const taken = () => {
      flight.current = null;
      fitted.current = null;
    };
    const target = c as unknown as THREE.EventDispatcher<{ start: object }>;
    target.addEventListener('start', taken);
    return () => target.removeEventListener('start', taken);
  }, []);

  const lookDown = (v: { x: number; y: number; distance: number }): View => ({ target: new THREE.Vector3(v.x, v.y, 0), position: new THREE.Vector3(v.x, v.y, v.distance) });
  const free = () => {
    const f = freeArea({ w: size.width, h: size.height }, panelRects(gl.domElement));
    return { ...f, top: Math.min(f.top + NAME_ROOM, f.bottom - 1) };
  };
  const screen = { w: size.width, h: size.height };
  const { fov } = camera as THREE.PerspectiveCamera;

  /** What the overview should fit; a change of it moves an untouched overview along. */
  const subject = () => {
    if (frame.map) return `${size.width}x${size.height} ${Object.values(mapBox(frame.map)).map(Math.round).join()}`;
    // Steps of a fifth: a layout that is settling should not drag the camera about.
    const off = frame.centre.toArray().map((v) => Math.round(v / (frame.extent / 2)));
    return `${size.width}x${size.height} ${Math.round(Math.log(frame.extent) / Math.log(1.2))} ${off.join()}`;
  };
  const overview = (c: View): View => {
    if (frame.map) return lookDown(fitBox(mapBox(frame.map), fov, screen, free()));
    const out = placedFor.current === 'graph' ? c.position.clone().sub(c.target).normalize() : GRAPH_VIEW.clone();
    const narrow = Math.min(1, size.width / size.height);
    const distance = (frame.extent * 1.1) / Math.sin((fov * Math.PI) / 360) / narrow;
    return { target: frame.centre.clone(), position: out.multiplyScalar(distance).add(frame.centre) };
  };
  const focus = (c: View): View | null => {
    const s = session.store.getState();
    const { map, model: m } = frame;
    const i = s.selection !== null && m ? m.index.get(s.selection) : undefined;
    // From the state: the frame still holds what was chosen before.
    const place = map ? placeIndex(s, map) : -1;
    if (map && place >= 0) return lookDown(fitCircle(map.places[place], fov, screen, free(), 0.92));
    if (i === undefined || !m) return null;
    const at = new THREE.Vector3().fromArray(frame.display, i * 3);
    if (map) {
      const file = m.tier[i] === 2 && m.parent[i] >= 0 && map.radius[m.parent[i]] > 0 ? m.parent[i] : i;
      const f = free();
      const room = Math.min(f.right - f.left, f.bottom - f.top);
      return lookDown(fitCircle({ x: map.pos[file * 3], y: map.pos[file * 3 + 1], r: map.radius[file] || 4 }, fov, screen, f, Math.min(0.8, (2 * FILE_FOCUS_PX) / room)));
    }
    const distance = frame.sceneRadius * (m.tier[i] === 0 ? 0.9 : m.tier[i] === 1 ? 0.35 : 0.14);
    return { target: at, position: c.position.clone().sub(c.target).normalize().multiplyScalar(distance).add(at) };
  };

  /** All the files of the agent whose work is shown. */
  const path = (c: View): View => {
    const { map, model: m } = frame;
    if (!map || !m) return overview(c);
    const b = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (const f of session.store.getState().work?.data?.files ?? []) {
      const i = m.index.get(f.node);
      if (i === undefined || !map.radius[i]) continue;
      // Room round a file, so that one alone is seen where it is.
      const r = Math.max(map.radius[i] * 6, map.bounds.r * 0.03);
      const [x, y] = [map.pos[i * 3], map.pos[i * 3 + 1]];
      b.left = Math.min(b.left, x - r);
      b.right = Math.max(b.right, x + r);
      b.top = Math.min(b.top, y - r);
      b.bottom = Math.max(b.bottom, y + r);
    }
    return Number.isFinite(b.left) ? lookDown(fitBox(b, fov, screen, free())) : overview(c);
  };

  useFrame((_, delta) => {
    const c = controls.current;
    if (!c || !frame.model) return;
    // After a rest the last frame may be minutes old.
    const dt = Math.min(delta, 0.05);
    // A slow machine sees fewer frames of a flight, not a longer one.
    const flown = Math.min(delta, 0.25);
    const cam = camera as THREE.PerspectiveCamera;
    const now: View = { position: cam.position, target: c.target };
    const R = frame.sceneRadius;
    if (Math.abs(cam.far - R * 30) > R * 0.1) {
      cam.near = Math.max(0.01, R * 0.0004);
      cam.far = R * 30;
      cam.updateProjectionMatrix();
      c.maxDistance = R * 12;
      c.minDistance = R * (frame.map ? 0.002 : 0.005);
    }
    const mode = frame.map ? 'map' : 'graph';
    const { cameraCue } = session.store.getState();
    let to: View | null = null;
    if (placedFor.current !== mode) {
      // The first look, and a change of view, are not journeys.
      const v = overview(now);
      cam.position.copy(v.position);
      c.target.copy(v.target);
      flight.current = null;
      fitted.current = subject();
      const first = placedFor.current === null;
      placedFor.current = mode;
      if (!first || cameraCue.kind === 'overview') doneCue.current = cameraCue.n;
    }
    if (cameraCue.n !== doneCue.current) {
      doneCue.current = cameraCue.n;
      fitted.current = null;
      if (cameraCue.kind === 'overview') {
        to = overview(now);
        fitted.current = subject();
      } else if (cameraCue.kind === 'focus') to = focus(now);
      else if (cameraCue.kind === 'work') to = path(now);
      else {
        const by = cameraCue.kind === 'zoom_in' ? 0.55 : 1.8;
        to = { target: c.target.clone(), position: cam.position.clone().sub(c.target).multiplyScalar(by).add(c.target) };
      }
    } else if (fitted.current !== null && !flight.current && fitted.current !== subject()) {
      fitted.current = subject();
      to = overview(now);
    }
    if (to) flight.current = { from: { position: cam.position.clone(), target: c.target.clone() }, to, t: still() ? 1 : 0 };
    // The SpacePilot wins over any fly-to in progress: a hand on the puck is
    // the stronger intent, and letting both write the camera makes it judder.
    if (puck(cam, c as unknown as { target: THREE.Vector3; minDistance: number; maxDistance: number }, dt)) {
      flight.current = null;
      fitted.current = null;
      invalidate();
    }
    const f = flight.current;
    if (f) {
      f.t = Math.min(1, f.t + (to ? 0 : flown) / FLIGHT_S);
      const k = ease(f.t);
      cam.position.lerpVectors(f.from.position, f.to.position, k);
      c.target.lerpVectors(f.from.target, f.to.target, k);
      if (f.t >= 1) flight.current = null;
      invalidate();
    }
    c.update();
    if (frame.map) return;
    const next = selectTier(cam.position.distanceTo(c.target), R, tier.current);
    if (next !== tier.current) {
      tier.current = next;
      dispatch({ type: 'current_tier', tier: next });
    }
  }, -2);

  const hand = flat
    ? {
        mouseButtons: { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE },
        touches: { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN },
        minPolarAngle: Math.PI / 2 - 0.2,
        maxPolarAngle: Math.PI / 2 + 0.95,
        minAzimuthAngle: -0.7,
        maxAzimuthAngle: 0.7,
        zoomToCursor: true,
      }
    : {
        mouseButtons: { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN },
        touches: { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN },
        minPolarAngle: 0,
        maxPolarAngle: Math.PI,
        minAzimuthAngle: -Infinity,
        maxAzimuthAngle: Infinity,
        zoomToCursor: false,
      };
  return <OrbitControls ref={controls as never} makeDefault enableDamping dampingFactor={0.12} rotateSpeed={0.6} zoomSpeed={0.9} {...hand} />;
}
