/**
 * Arrows on the map, from what depends to what it depends on: between
 * repositories, between the parts of the chosen folder, or from and to the
 * chosen file. A handful at a time; the full lists are in the inspector.
 */
import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import { mapLinks, mapOf, placeIndex, type MapLink } from '../map/estate';
import { fileLinks } from '../map/fileLinks';
import type { EstateMap } from '../map/estateMap';
import { useCs } from '../store';
import { useScene } from './context';
import { pxPerUnit } from './mapView';
import { RIBBON_FRAGMENT, RIBBON_VERTEX, ribbonGeometry, setRibbonStep } from './ribbon';

const MAX_ARROWS = 320;
/** Folder links drawn at once. */
const MAX_FOLDER_LINKS = 28;
const STEPS = 18;
/** The last steps form the head. */
const HEAD_STEPS = 1;

type Rgb = readonly [number, number, number];
/** The colours the inspector's headings share. */
export const USES_RGB: Rgb = [0.45, 0.74, 1];
export const USED_BY_RGB: Rgb = [1, 0.7, 0.36];
const PACKAGE_RGB: Rgb = [0.72, 0.82, 1];
const ANSWER_RGB: Rgb = [1, 0.9, 0.5];

/** How far an arrow may bend, as a share of its length: the least that passes the discs between. */
const BENDS = [0.16, -0.16, 0.34, -0.34, 0.55, -0.55];

interface Arrow {
  bend?: number;
  a: { x: number; y: number; r: number };
  b: { x: number; y: number; r: number };
  width: number;
  rgb: Rgb;
  alpha: number;
}

type Disc = { x: number; y: number; r: number };

/** From one middle to the other, by default bent to its own left, so a pair of opposite ones stay apart. */
function arc(a: Disc, b: Disc, bend = BENDS[0]): THREE.QuadraticBezierCurve {
  const c = new THREE.Vector2((a.x + b.x) / 2 - (b.y - a.y) * bend, (a.y + b.y) / 2 + (b.x - a.x) * bend);
  return new THREE.QuadraticBezierCurve(new THREE.Vector2(a.x, a.y), c, new THREE.Vector2(b.x, b.y));
}

/** The bend that crosses the least of `others`: an arrow over a third disc reads as a link of it. */
export function clearBend(a: Disc, b: Disc, others: readonly Disc[]): number {
  let best = BENDS[0];
  let least = Infinity;
  for (const bend of BENDS) {
    const crossed = arc(a, b, bend).getPoints(24).filter((p) => others.some((o) => Math.hypot(p.x - o.x, p.y - o.y) < o.r)).length;
    if (crossed < least) [best, least] = [bend, crossed];
  }
  return best;
}

export function MapLinks() {
  const { frame } = useScene();
  const { camera, size, invalidate } = useThree();
  const model = useCs((s) => s.model);
  const estate = useCs((s) => s.estate);
  const place = useCs((s) => s.place);
  const selection = useCs((s) => s.selection);
  const highlight = useCs((s) => s.highlight);
  const hidden = useCs((s) => s.filter.hiddenRoots);
  const map = mapOf({ model, estate });

  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: RIBBON_VERTEX,
        fragmentShader: RIBBON_FRAGMENT,
        side: THREE.DoubleSide, // a ribbon faces either way, by its direction on screen
        uniforms: { uViewport: { value: new THREE.Vector2(1920, 1080) }, uOpacity: { value: 1 } },
        transparent: true,
        depthTest: false,
        depthWrite: false,
      }),
    [],
  );
  const geometry = useMemo(() => ribbonGeometry(MAX_ARROWS * STEPS), []);
  useEffect(() => () => {
    geometry.dispose();
    material.dispose();
  }, [geometry, material]);

  const folders = useMemo<MapLink[]>(() => {
    if (!map || !model) return [];
    const at = placeIndex({ model, estate, place, selection }, map);
    // Beside a chosen file only its own links are drawn.
    if (at < 0 && selection !== null) return [];
    const shown = (k: number) => !hidden.some((r) => map.places[k].path === r || map.places[k].path.startsWith(`${r}/`));
    return mapLinks(map, model, estate, at)
      .filter((l) => shown(l.from) && shown(l.to))
      .slice(0, MAX_FOLDER_LINKS);
  }, [map, model, estate, place, selection, hidden]);

  const bends = useMemo(() => {
    if (!map) return [];
    const siblings = (k: number) => (map.places[k].parent < 0 ? map.places.filter((p) => p.depth === 0) : map.places[map.places[k].parent].children.map((c) => map.places[c]));
    return folders.map(({ from, to }) => {
      const [a, b] = [map.places[from], map.places[to]];
      return a.parent === b.parent ? clearBend(a, b, siblings(from).filter((p) => p !== a && p !== b)) : BENDS[0];
    });
  }, [map, folders]);

  const files = useMemo(() => {
    const i = selection !== null ? model?.index.get(selection) : undefined;
    return model && i !== undefined && model.tier[i] > 0 ? fileLinks(model, i) : null;
  }, [model, selection]);

  // What to draw is worked out here, not in props, so the canvas has to be told.
  useEffect(() => invalidate(), [folders, files, invalidate]);

  useFrame(() => {
    if (!map || !model || frame.map !== map) return;
    (material.uniforms.uViewport.value as THREE.Vector2).set(size.width, size.height);
    const arrows = [...folderArrows(map, folders, bends, frame.hoverPlace), ...nodeArrows()].slice(0, MAX_ARROWS);
    const cam = camera as THREE.PerspectiveCamera;
    let quads = 0;
    for (const w of arrows) quads = draw(w, quads, cam);
    for (const name of ['position', 'aNext', 'aWidth', 'aColor']) {
      const at = geometry.getAttribute(name) as THREE.BufferAttribute;
      at.clearUpdateRanges();
      at.addUpdateRange(0, quads * 4 * at.itemSize);
      at.needsUpdate = true;
    }
    geometry.setDrawRange(0, quads * 6);
  });

  function nodeArrows(): Arrow[] {
    const m = model!;
    /** A symbol in a closed file is shown as the file. */
    const spot = (i: number) => {
      const j = frame.weight[i] < 0.3 && m.tier[i] === 2 && m.parent[i] >= 0 ? m.parent[i] : i;
      return map!.radius[j] > 0 ? { x: frame.display[j * 3], y: frame.display[j * 3 + 1], r: map!.radius[j], j } : null;
    };
    const out: Arrow[] = [];
    const add = (from: number, to: number, rgb: Rgb, alpha: number, width: number) => {
      const a = spot(from);
      const b = spot(to);
      if (a && b && a.j !== b.j) out.push({ a, b, rgb, alpha, width });
    };
    if (highlight) {
      const pairs: [number, number][] = [...highlight.edgePairs];
      for (let k = 1; k < highlight.path.length; k++) pairs.push([highlight.path[k - 1], highlight.path[k]]);
      for (const [s, t] of pairs) {
        const i = m.index.get(s);
        const j = m.index.get(t);
        if (i !== undefined && j !== undefined) add(i, j, ANSWER_RGB, 0.9, 2.4);
      }
    }
    if (files && selection !== null) {
      const i = m.index.get(selection)!;
      // Many links make a fan: thinner, so that the ends stay legible.
      const many = files.uses.length + files.usedBy.length > 40 ? 0.55 : 0.85;
      for (const f of files.uses) add(i, f, USES_RGB, many, 1.8);
      for (const f of files.usedBy) add(f, i, USED_BY_RGB, many, 1.8);
    }
    return out;
  }

  function draw(w: Arrow, quads: number, cam: THREE.PerspectiveCamera): number {
    const { a, b } = w;
    const curve = arc(a, b, w.bend);
    // Leave the first disc and stop short of the second.
    const outside = (t: number, o: Arrow['a']) => {
      const p = curve.getPoint(t);
      return Math.hypot(p.x - o.x, p.y - o.y) > o.r;
    };
    const cross = (o: Arrow['a'], inner: number, outer: number) => {
      for (let k = 0; k < 14; k++) {
        const mid = (inner + outer) / 2;
        if (outside(mid, o)) outer = mid;
        else inner = mid;
      }
      return outer;
    };
    // One disc inside the other (a folder and its own part) has no gap to cross.
    if (!outside(1, a) || !outside(0, b)) return quads;
    const t0 = cross(a, 0, 1);
    const t1 = cross(b, 1, 0);
    if (t1 <= t0) return quads;
    const end = curve.getPoint(t1);
    const px = pxPerUnit(cam, size.height, end.x, end.y);
    const length = curve.getPoint(t0).distanceTo(end) * px;
    if (length < 4) return quads;
    const head = Math.min(0.5, (6 + 2.2 * w.width) / length) * (t1 - t0);
    const body = STEPS - HEAD_STEPS;
    const z = new THREE.Vector3();
    const p = new THREE.Vector3();
    for (let s = 0; s < STEPS; s++) {
      const inHead = s >= body;
      const from = inHead ? t1 - head : t0 + ((t1 - head - t0) * s) / body;
      const to = inHead ? t1 : t0 + ((t1 - head - t0) * (s + 1)) / body;
      const u = curve.getPoint(from);
      const v = curve.getPoint(to);
      p.set(u.x, u.y, 0);
      z.set(v.x, v.y, 0);
      const fade = (t: number) => w.alpha * (0.35 + (0.65 * (t - t0)) / (t1 - t0));
      const wide = inHead ? w.width * 2.4 + 5 : w.width;
      setRibbonStep(geometry, quads++, p, z, wide, inHead ? 0 : w.width, [...w.rgb, fade(from)], [...w.rgb, fade(to)]);
    }
    return quads;
  }

  return <mesh geometry={geometry} material={material} frustumCulled={false} renderOrder={4} raycast={() => null} />;
}

function folderArrows(map: EstateMap, links: readonly MapLink[], bends: readonly number[], hover: number): Arrow[] {
  if (!links.length) return [];
  const most = Math.max(...links.map((l) => l.count));
  // The top-level folder under the pointer brings its links forward.
  let top = hover;
  while (top >= 0 && map.places[top].parent >= 0) top = map.places[top].parent;
  const touches = (l: MapLink) => l.from === top || l.to === top || l.from === hover || l.to === hover;
  const pick = links.some(touches);
  return links.map((l, k) => ({
    a: map.places[l.from],
    b: map.places[l.to],
    bend: bends[k],
    width: (l.kind === 'package' ? 2.4 : 1.6) + 4 * Math.sqrt(l.count / most),
    rgb: pick && touches(l) ? (l.from === top || l.from === hover ? USES_RGB : USED_BY_RGB) : PACKAGE_RGB,
    alpha: pick ? (touches(l) ? 0.95 : 0.2) : 0.85,
  }));
}
