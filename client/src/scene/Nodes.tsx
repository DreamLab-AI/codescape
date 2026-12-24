/**
 * All nodes as ONE InstancedMesh of camera-facing quads with SDF-sphere
 * shading (flat discs on the map). Only the nodes FrameState lists are written
 * and drawn, so a frame costs what is in sight, not the size of the graph.
 */
import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { useCs, dispatch } from '../store';
import { ancestry, nodeAt, placeAt } from '../map/estateMap';
import { useScene } from './context';
import { groundPoint, pxPerUnit } from './mapView';
import { NodePicker } from './Picking';
import { NODE_FRAGMENT, NODE_VERTEX } from './shaders';

export const BG = new THREE.Color('#0b0e14');

function baseSize(tier: number, importance: number, sizeNorm: number): number {
  if (tier === 0) return 9 + 12 * Math.sqrt(sizeNorm);
  if (tier === 1) return 3 + 3 * importance;
  return 1.1 + 2.6 * importance;
}

/** A dot is clicked for itself from this radius on screen, in px; below it, for its folder. */
const AIM_PX = 3.5;
/** The smallest folder a click chooses, by radius on screen. */
const PLACE_AIM_PX = 26;

/** Emissive strength from `?emissive=` (0..1), default 0.7. */
function readEmissive(): number {
  try {
    const raw = new URLSearchParams(window.location.search).get('emissive');
    if (raw === null) return 0.7;
    const v = Number(raw);
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.7;
  } catch {
    return 0.7;
  }
}

export function Nodes() {
  const { session, frame } = useScene();
  const model = useCs((s) => s.model);
  const map = useCs((s) => s.view === 'map');
  const { gl, camera, size, invalidate } = useThree();
  const lastVersion = useRef(-1);

  const uniforms = useMemo(
    () => ({
      uScale: { value: 1 },
      uMinPx: { value: 1.6 },
      uViewportH: { value: 1080 },
      uProjScale: { value: 1000 },
      uBg: { value: new THREE.Vector3(BG.r, BG.g, BG.b) },
      uFlat: { value: 0 },
      // Self-lit community colour (operator request 2026-10-18); override with ?emissive=0..1.
      uEmissive: { value: readEmissive() },
    }),
    [],
  );
  const material = useMemo(
    () => new THREE.ShaderMaterial({ vertexShader: NODE_VERTEX, fragmentShader: NODE_FRAGMENT, uniforms, depthWrite: true, depthTest: true, transparent: false }),
    [uniforms],
  );
  const picker = useMemo(() => new NodePicker(uniforms), [uniforms]);
  const mesh = useRef<THREE.InstancedMesh>(null);

  // Geometry with instance attributes, rebuilt when the index space changes.
  const geometry = useMemo(() => {
    const g = new THREE.BufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    const n = Math.max(1, model?.n ?? 1);
    g.setAttribute('iPos', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('iColor', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('iParams', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4).setUsage(THREE.DynamicDrawUsage));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    lastVersion.current = -1;
    return g;
  }, [model?.index]);

  const maxSize = useMemo(() => {
    let mx = 1;
    if (model) for (let i = 0; i < model.n; i++) if (model.tier[i] === 0 && model.snapshot.nodes[i].size > mx) mx = model.snapshot.nodes[i].size;
    return mx;
  }, [model]);

  useEffect(() => {
    picker.attach(geometry, model?.n ?? 0);
    return () => geometry.dispose();
  }, [geometry, picker, model?.index]);

  useEffect(() => () => {
    material.dispose();
    picker.dispose();
  }, [material, picker]);

  // Pointer interaction via GPU picking.
  useEffect(() => {
    const el = gl.domElement;
    let down: { x: number; y: number } | null = null;
    let lastHover = 0;
    const local = (e: PointerEvent | MouseEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
    };
    const pickAt = (e: PointerEvent | MouseEvent) => {
      const p = local(e);
      const i = picker.pick(gl, camera as THREE.PerspectiveCamera, p.x, p.y, p.w, p.h);
      const m = frame.model;
      if (!m || i < 0 || i >= frame.drawnCount) return null;
      const node = frame.drawn[i];
      if (frame.weight[node] <= 0.05) return null;
      return m.ids[node];
    };
    /** What a click means on the map: a dot too small to aim at stands for its folder. */
    const aimAt = (e: PointerEvent | MouseEvent): { id: number | null; place: number } => {
      const { map, model: m } = frame;
      if (!map || !m) return { id: pickAt(e), place: -1 };
      const p = local(e);
      const cam = camera as THREE.PerspectiveCamera;
      const at = groundPoint(cam, p.x / p.w, p.y / p.h);
      const i = at ? nodeAt(map, at.x, at.y, (j) => frame.weight[j] > 0.05, (f) => frame.open[f] > 0.3) : -1;
      if (i >= 0 && map.radius[i] * pxPerUnit(cam, p.h, at!.x, at!.y) >= AIM_PX) return { id: m.ids[i], place: -1 };
      const chain = at ? ancestry(map, placeAt(map, at.x, at.y)) : [];
      const big = chain.filter((k, d) => d === 0 || map.places[k].r * pxPerUnit(cam, p.h, map.places[k].x, map.places[k].y) >= PLACE_AIM_PX);
      return { id: null, place: big.at(-1) ?? -1 };
    };
    const onMove = (e: PointerEvent) => {
      if (e.buttons !== 0) return;
      const now = performance.now();
      if (now - lastHover < 50) return;
      lastHover = now;
      const { id, place } = aimAt(e);
      dispatch({ type: 'hover', id });
      el.style.cursor = id !== null || place >= 0 ? 'pointer' : '';
      if (place !== frame.hoverPlace) {
        frame.hoverPlace = place;
        invalidate();
      }
    };
    const onDown = (e: PointerEvent) => {
      down = { x: e.clientX, y: e.clientY };
    };
    const onUp = (e: PointerEvent) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4 || e.button !== 0) {
        down = null;
        return;
      }
      down = null;
      act(e, false);
    };
    const act = (e: PointerEvent | MouseEvent, fly: boolean) => {
      const { id, place } = aimAt(e);
      if (id !== null) dispatch({ type: 'select', id, fly });
      else if (frame.map) dispatch({ type: 'place', path: place >= 0 ? frame.map.places[place].path : null, fly: fly && place >= 0 });
    };
    const onDbl = (e: MouseEvent) => act(e, true);
    const onLeave = () => {
      dispatch({ type: 'hover', id: null });
      frame.hoverPlace = -1;
      invalidate();
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('dblclick', onDbl);
    el.addEventListener('pointerleave', onLeave);
    return () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('dblclick', onDbl);
      el.removeEventListener('pointerleave', onLeave);
    };
  }, [gl, camera, picker, frame, invalidate]);

  useFrame(() => {
    const m = frame.model;
    if (!m || m !== model || !mesh.current) return;
    const { map } = frame;
    const cam = camera as THREE.PerspectiveCamera;
    uniforms.uFlat.value = map ? 1 : 0;
    uniforms.uMinPx.value = map ? 1.3 : 1.6;
    uniforms.uScale.value = map ? 1 : frame.sceneRadius / 400;
    uniforms.uViewportH.value = size.height;
    uniforms.uProjScale.value = size.height / 2 / Math.tan((cam.fov * Math.PI) / 360);
    if (frame.version === lastVersion.current) return;
    lastVersion.current = frame.version;
    // On the map nodes lie in one plane and are painted in order.
    if (material.depthTest === !!map) {
      for (const mat of [material, picker.material]) mat.depthTest = mat.depthWrite = !map;
    }
    const buffers = session.pipeline.buffers;
    const count = frame.drawnCount;
    const attribute = (name: string) => geometry.getAttribute(name) as THREE.InstancedBufferAttribute;
    const pos = attribute('iPos').array as Float32Array;
    const col = attribute('iColor').array as Float32Array;
    const par = attribute('iParams').array as Float32Array;
    for (let k = 0; k < count; k++) {
      const i = frame.drawn[k];
      const w = frame.weight[i];
      pos[k * 3] = frame.display[i * 3];
      pos[k * 3 + 1] = frame.display[i * 3 + 1];
      pos[k * 3 + 2] = frame.display[i * 3 + 2];
      const c = frame.nodeColour(i, m.tier[i] === 0 ? m.community[i] : buffers.community[i]);
      col[k * 3] = c[0];
      col[k * 3 + 1] = c[1];
      col[k * 3 + 2] = c[2];
      par[k * 4] = map ? 2 * map.radius[i] * (0.4 + 0.6 * w) : baseSize(m.tier[i], buffers.centrality[i] || m.importance[i], m.snapshot.nodes[i].size / maxSize) * (0.25 + 0.75 * w);
      par[k * 4 + 1] = frame.heat[i];
      // An open file is the ground its symbols lie on.
      par[k * 4 + 2] = frame.alpha[i] * (1 - 0.8 * frame.open[i]);
      par[k * 4 + 3] = frame.flags[i];
    }
    for (const name of ['iPos', 'iColor', 'iParams']) {
      const at = attribute(name);
      at.clearUpdateRanges();
      at.addUpdateRange(0, count * at.itemSize);
      at.needsUpdate = true;
    }
    mesh.current.count = count;
    picker.count = count;
  });

  if (!model || model.n === 0) return null;
  return <instancedMesh ref={mesh} key={model.n} args={[geometry, material, model.n]} frustumCulled={false} renderOrder={map ? 3 : 0} raycast={() => null} />;
}
