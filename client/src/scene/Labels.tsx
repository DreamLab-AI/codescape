/**
 * Labels: a glyph atlas (CanvasTexture, built once) drawn as instanced
 * screen-aligned quads. What may be named is listed by mapLabels.ts, or in the
 * graph view by importance / distance²; labelSelect.ts chooses among those, and
 * name tags find their places between them.
 */
import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { placeTags, tagRect, type Shift, type TagBox } from '../agents';
import { whoIsHere } from '../presence';
import { useCs } from '../store';
import { useWorkShown } from '../work';
import { useScene } from './context';
import { FLAG_HIGHLIGHT, FLAG_HOVER, FLAG_SELECTED } from './frameState';
import { labelScore, selectLabels, topK, type Box, type LabelCandidate, type Placed, type SelectOptions } from './labelSelect';
import { clip, mapLabels, mapScale, MAX_CHARS, type LabelItem } from './mapLabels';
import { PANELS, panelRects } from './mapView';
import { Throttle } from './redraw';

const MAX_LABELS = 300;
/** Panels open, fold and grow now and then; asking where they are costs a layout. */
const PANELS_MS = 500;
/** In the graph view, frames from one choice among all the nodes to the next. */
const CHOOSE_EVERY = 3;
/** Numbers along an agent's path give way to the names of repositories and their first folders. */
const NUMBER_SCORE = 4900;
/** What labels use beyond ASCII. */
const EXTRA = '·…–×→';
const FIRST = 32;
const LAST = 126;
const CELL_W = 48;
const CELL_H = 56;
const COLS = 16;
const FONT_PX = 36;

/** Place of a character in the atlas; one it has not got becomes a question mark. */
function glyphIndex(text: string, k: number): number {
  const c = text.charCodeAt(k);
  if (c >= FIRST && c <= LAST) return c - FIRST;
  const x = EXTRA.indexOf(text[k]);
  return x >= 0 ? LAST - FIRST + 1 + x : 63 - FIRST;
}

export interface GlyphAtlas {
  texture: THREE.CanvasTexture;
  /** Advance per glyph in atlas px (see `glyphIndex`). */
  advance: Float32Array;
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
  fontPx: number;
}

export function buildGlyphAtlas(): GlyphAtlas {
  const count = LAST - FIRST + 1 + EXTRA.length;
  const rows = Math.ceil(count / COLS);
  const canvas = document.createElement('canvas');
  canvas.width = COLS * CELL_W;
  canvas.height = rows * CELL_H;
  const ctx = canvas.getContext('2d');
  const advance = new Float32Array(count);
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = `600 ${FONT_PX}px "Inter", "Segoe UI", system-ui, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';
    for (let k = 0; k < count; k++) {
      const ch = FIRST + k <= LAST ? String.fromCharCode(FIRST + k) : EXTRA[FIRST + k - LAST - 1];
      const x = (k % COLS) * CELL_W + 4;
      const y = Math.floor(k / COLS) * CELL_H + CELL_H / 2;
      advance[k] = Math.min(CELL_W - 12, Math.max(8, ctx.measureText(ch).width));
      ctx.lineWidth = 7;
      ctx.strokeStyle = 'rgba(0,0,0,0.9)';
      ctx.strokeText(ch, x, y);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(ch, x, y);
    }
  } else {
    advance.fill(FONT_PX * 0.6);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.colorSpace = THREE.NoColorSpace;
  return { texture, advance, cols: COLS, rows, cellW: CELL_W, cellH: CELL_H, fontPx: FONT_PX };
}

/** Pixel width of `text` at `px` font size using the atlas advances. */
export function textWidth(atlas: Pick<GlyphAtlas, 'advance' | 'fontPx'>, text: string, px: number): number {
  let w = 0;
  for (let k = 0; k < text.length; k++) w += atlas.advance[glyphIndex(text, k)];
  return (w * px) / atlas.fontPx;
}

const VERT = /* glsl */ `
attribute vec3 aAnchor;
attribute vec4 aGlyph;   // x offset px, y offset px, glyph width px (screen), glyph index
attribute vec4 aColor;
attribute float aPx;     // font px on screen
uniform vec2 uViewport;
uniform vec2 uAtlas;     // cols, rows
uniform vec2 uCell;      // cell w, h (atlas px)
uniform float uFontPx;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  vec4 clip = projectionMatrix * modelViewMatrix * vec4(aAnchor, 1.0);
  float scale = aPx / uFontPx;
  vec2 cellPx = uCell * scale;
  // position.xy in [0,1]^2 over the glyph cell; glyph quad is the full cell height, advance-trimmed width.
  vec2 corner = vec2(position.x * (aGlyph.z + 8.0 * scale), (position.y - 0.5) * cellPx.y);
  vec2 px = vec2(aGlyph.x - 4.0 * scale, aGlyph.y) + corner;
  clip.xy += px / (uViewport * 0.5) * clip.w;
  gl_Position = clip;
  float idx = aGlyph.w;
  float col = mod(idx, uAtlas.x);
  float row = floor(idx / uAtlas.x);
  float u0 = col / uAtlas.x;
  float uw = (aGlyph.z / scale + 8.0) / (uCell.x * uAtlas.x);
  float v1 = 1.0 - row / uAtlas.y;
  vUv = vec2(u0 + position.x * uw, v1 - (1.0 - position.y) / uAtlas.y);
  vColor = aColor;
}
`;
const FRAG = /* glsl */ `
uniform sampler2D uMap;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  vec4 t = texture2D(uMap, vUv);
  if (t.a < 0.04) discard;
  // White fill tinted by colour; the black outline stays black.
  gl_FragColor = vec4(t.rgb * vColor.rgb, t.a * vColor.a);
}
`;

export function Labels() {
  const { session, frame, tags } = useScene();
  const model = useCs((s) => s.model);
  const actors = useCs((s) => s.actors);
  const work = useCs((s) => s.work?.data ?? null);
  const did = useWorkShown();
  const { size, camera, invalidate } = useThree();
  const atlas = useMemo(() => buildGlyphAtlas(), []);
  const capacity = MAX_LABELS * MAX_CHARS + 64 * MAX_CHARS;
  const geometry = useMemo(() => {
    const g = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    quad.translate(0.5, 0.5, 0);
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    g.setAttribute('aAnchor', new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aGlyph', new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aColor', new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aPx', new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1).setUsage(THREE.DynamicDrawUsage));
    g.instanceCount = 0;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    return g;
  }, [capacity]);
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms: {
          uMap: { value: atlas.texture },
          uViewport: { value: new THREE.Vector2(1920, 1080) },
          uAtlas: { value: new THREE.Vector2(atlas.cols, atlas.rows) },
          uCell: { value: new THREE.Vector2(atlas.cellW, atlas.cellH) },
          uFontPx: { value: atlas.fontPx },
        },
        transparent: true,
        depthTest: false,
        depthWrite: false,
      }),
    [atlas],
  );
  useEffect(() => () => {
    geometry.dispose();
    material.dispose();
    atlas.texture.dispose();
  }, [geometry, material, atlas]);

  /** The labels drawn, and where each was moved to. */
  const drawn = useRef<{ item: LabelItem; at: Placed }[]>([]);
  /** The model `drawn` indexes into: a delta renumbers the nodes. */
  const drawnFor = useRef<unknown>(null);
  const shown = useRef<ReadonlySet<string>>(new Set());
  const frameNo = useRef(0);
  const lastCam = useRef(new THREE.Matrix4());
  const lastFrame = useRef('');
  const tagsAt = useRef(new Map<number, Shift>());
  const panels = useRef<Box[]>([]);
  const lookAtPanels = useMemo(() => new Throttle(PANELS_MS, invalidate), [invalidate]);
  const canvas = useRef<Element | null>(null);
  // A panel that opens, folds or closes asks for no frame, and the labels under it have to go.
  useEffect(() => {
    const look = () => {
      if (!canvas.current || !lookAtPanels.ready(performance.now())) return;
      const now = panelRects(canvas.current);
      if (JSON.stringify(now) !== JSON.stringify(panels.current)) invalidate();
      panels.current = now;
    };
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(look);
    const watch = () => {
      sizes?.disconnect();
      for (const el of document.querySelectorAll(PANELS)) sizes?.observe(el);
    };
    watch();
    const tree = new MutationObserver(() => {
      watch();
      look();
    });
    tree.observe(document.body, { childList: true, subtree: true });
    return () => {
      tree.disconnect();
      sizes?.disconnect();
      lookAtPanels.stop();
    };
  }, [lookAtPanels, invalidate]);

  useFrame(({ gl }) => {
    const m = frame.model;
    if (!m || m !== model) return;
    (material.uniforms.uViewport.value as THREE.Vector2).set(size.width, size.height);
    frameNo.current++;
    canvas.current = gl.domElement;
    // A look refused now is made later, with a frame of its own: the last one has to be right.
    if (lookAtPanels.ready(performance.now())) panels.current = panelRects(gl.domElement);
    camera.updateMatrixWorld();
    const boxes = tagBoxes();
    const now = [frame.version, did.from, did.to, size.width, size.height, frame.hoverPlace, ...panels.current.flatMap((p) => [p.left, p.top, p.right, p.bottom].map(Math.round)), ...boxes.flatMap((t) => [t.focus, t.w, t.h])].join();
    const renumbered = drawnFor.current !== m;
    if (!renumbered && lastCam.current.equals(camera.matrixWorld) && lastFrame.current === now) return;
    let items: LabelItem[];
    if (!renumbered && !frame.map && frameNo.current % CHOOSE_EVERY) {
      // Choosing among a whole graph is dear: those drawn follow their nodes now, and the
      // choice is made on a later frame, which has to come even if nothing else asks.
      invalidate();
      items = drawn.current.map(({ item }) => ({ ...item, ...at(item.node!) }));
    } else {
      lastCam.current.copy(camera.matrixWorld);
      lastFrame.current = now;
      items = [...(frame.map ? onMap() : inGraph()), ...numbers()];
    }
    drawnFor.current = m;
    arrange(items, boxes);
    writeInstances();
  });

  const at = (i: number) => ({ x: frame.display[i * 3], y: frame.display[i * 3 + 1], z: frame.display[i * 3 + 2] });

  /** The name tags whose nodes are before the camera. */
  function tagBoxes(): (TagBox & { focus: number; el: HTMLDivElement })[] {
    const out: (TagBox & { focus: number; el: HTMLDivElement })[] = [];
    const v = new THREE.Vector3();
    for (const [focus, el] of tags) {
      const i = frame.model!.index.get(focus);
      if (i === undefined) continue;
      v.fromArray(frame.display, i * 3).project(camera);
      if (v.z > 1) continue;
      out.push({ focus, el, x: ((v.x + 1) / 2) * size.width, y: ((1 - v.y) / 2) * size.height, w: el.offsetWidth, h: el.offsetHeight, last: tagsAt.current.get(focus) });
    }
    return out;
  }

  /** Give the labels and the name tags their places: tags go between the labels, and where they cannot, lesser labels give way. */
  function arrange(items: LabelItem[], boxes: ReturnType<typeof tagBoxes>): void {
    const cands = candidates(items);
    const opt: SelectOptions = { max: MAX_LABELS, width: size.width, height: size.height, panels: panels.current, shown: shown.current };
    let placed = selectLabels(cands, opt);
    if (boxes.length) {
      const firm = placed.filter((p) => items[p.index].firm || items[p.index].pinned).map((p) => p.box);
      const moved = placeTags(boxes, { panels: panels.current, firm, labels: placed.map((p) => p.box) }, { w: size.width, h: size.height });
      const over: Box[] = [];
      tagsAt.current.clear();
      moved.forEach((s, k) => {
        const { style } = boxes[k].el;
        style.visibility = s ? '' : 'hidden';
        if (!s) return;
        style.transform = `translate(${Math.round(s.dx)}px, ${Math.round(s.dy)}px)`;
        tagsAt.current.set(boxes[k].focus, s);
        over.push(tagRect(boxes[k], s));
      });
      placed = selectLabels(cands, { ...opt, tags: over });
    }
    drawn.current = placed.map((p) => ({ item: items[p.index], at: p }));
    shown.current = new Set(drawn.current.map((d) => d.item.key));
  }

  function onMap(): LabelItem[] {
    return mapLabels({ ...frame, model: frame.model!, map: frame.map! } as Parameters<typeof mapLabels>[0], mapScale(camera as THREE.PerspectiveCamera, size.height), (t, px) => textWidth(atlas, t, px));
  }

  /** The numbers of the files an agent worked on, over their marks: those that are joined, the chosen one and the one pointed at. The latest are placed first. */
  function numbers(): LabelItem[] {
    const m = frame.model!;
    const out: LabelItem[] = [];
    const s = frame.selectedIndex;
    const chosen = s >= 0 && m.tier[s] === 2 ? m.parent[s] : s;
    for (const [k, r] of did.rows.entries()) {
      const i = m.index.get(r.node);
      if (i === undefined || !frame.visible[i]) continue;
      const marked = i === chosen || i === frame.hoverIndex;
      if (!marked && (k < did.from || k >= did.to)) continue;
      const late = r.times[r.times.length - 1].ts / (work!.to_ms || 1);
      out.push({ node: i, text: String(r.n), ...at(i), lift: 15, px: 12.5, rgb: [1, 1, 1], alpha: 1, score: marked ? 1e9 : NUMBER_SCORE + late, key: `w${r.node}` });
    }
    return out;
  }

  /** Where each would be on screen. */
  function candidates(items: LabelItem[]): LabelCandidate[] {
    const e = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements;
    const cands: LabelCandidate[] = [];
    items.forEach((it, index) => {
      const w = e[3] * it.x + e[7] * it.y + e[11] * it.z + e[15];
      if (w <= 0.01) return;
      const x = ((e[0] * it.x + e[4] * it.y + e[8] * it.z + e[12]) / w + 1) * (size.width / 2);
      const y = (1 - (e[1] * it.x + e[5] * it.y + e[9] * it.z + e[13]) / w) * (size.height / 2);
      if (x < -100 || x > size.width + 100 || y < -100 || y > size.height + 100) return;
      const h = it.px * 1.25;
      const below = it.below ?? 0;
      cands.push({ index, x, y: y - it.lift + h / 2 + below, w: Math.max(textWidth(atlas, it.text, it.px), it.wide ?? 0) + 6, h: h + below, score: it.score, pinned: it.pinned, group: it.group, after: it.after, slide: it.slide, key: it.key });
    });
    return cands;
  }

  function inGraph(): LabelItem[] {
    const m = frame.model!;
    const cam = camera.position;
    const pinned = new Set<number>();
    if (frame.selectedIndex >= 0) pinned.add(frame.selectedIndex);
    if (frame.hoverIndex >= 0) pinned.add(frame.hoverIndex);
    /** Where somebody is: named before all others, but not on top of them. */
    const visited = new Set<number>();
    for (const w of whoIsHere({ actors, presence: [], me: null }, null, Date.now())) {
      const i = m.index.get(w.focus);
      if (i !== undefined && !pinned.has(i) && frame.weight[i] >= 0.6) visited.add(i);
    }
    const view = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const p = new THREE.Vector3();
    function* scored(): Generator<{ i: number; score: number }> {
      for (let k = 0; k < frame.drawnCount; k++) {
        const i = frame.drawn[k];
        if (frame.weight[i] < 0.6 || frame.alpha[i] < 0.5 || pinned.has(i) || visited.has(i)) continue;
        p.fromArray(frame.display, i * 3);
        if (!view.containsPoint(p)) continue;
        const imp = (frame.flags[i] & FLAG_HIGHLIGHT ? 2 : 0) + (m.tier[i] === 0 ? 1.5 : m.tier[i] === 1 ? 0.35 : 0) + (session.pipeline.buffers.centrality[i] || m.importance[i]);
        yield { i, score: labelScore(imp, p.distanceTo(cam)) };
      }
    }
    const best = [...[...pinned, ...visited].map((i) => ({ i, score: i === frame.selectedIndex ? 2e9 : 1e9 })), ...topK(scored(), 1500)];
    return best.map(({ i, score }) => {
      const t = m.tier[i];
      const marked = (frame.flags[i] & (FLAG_SELECTED | FLAG_HOVER | FLAG_HIGHLIGHT)) !== 0;
      const px = (t === 0 ? 17 : t === 1 ? 13 : 12) + (frame.flags[i] & (FLAG_SELECTED | FLAG_HOVER) ? 3 : 0);
      const { label } = m.snapshot.nodes[i];
      return {
        node: i,
        text: clip(t === 0 ? `${label}/` : label, 32),
        x: frame.display[i * 3],
        y: frame.display[i * 3 + 1],
        z: frame.display[i * 3 + 2],
        lift: 10 + px * 0.6,
        px,
        rgb: marked ? [1, 0.95, 0.75] : t === 0 ? [0.92, 0.95, 1] : [0.78, 0.82, 0.88],
        alpha: pinned.has(i) ? 1 : Math.min(1, frame.weight[i] * 1.2) * (frame.alpha[i] < 1 && !marked ? 0.5 : 1),
        score,
        pinned: pinned.has(i),
        key: `n${m.ids[i]}`,
      };
    });
  }

  function writeInstances(): void {
    const anchor = geometry.getAttribute('aAnchor').array as Float32Array;
    const glyph = geometry.getAttribute('aGlyph').array as Float32Array;
    const color = geometry.getAttribute('aColor').array as Float32Array;
    const pxA = geometry.getAttribute('aPx').array as Float32Array;
    let g = 0;
    for (const { item: it, at } of drawn.current) {
      const scale = it.px / atlas.fontPx;
      let x = at.dx - textWidth(atlas, it.text, it.px) / 2;
      for (let k = 0; k < it.text.length && g < capacity; k++) {
        const gi = glyphIndex(it.text, k);
        const adv = atlas.advance[gi] * scale;
        if (it.text[k] !== ' ') {
          anchor[g * 3] = it.x;
          anchor[g * 3 + 1] = it.y;
          anchor[g * 3 + 2] = it.z;
          glyph[g * 4] = x;
          glyph[g * 4 + 1] = it.lift - at.dy;
          glyph[g * 4 + 2] = adv;
          glyph[g * 4 + 3] = gi;
          color[g * 4] = it.rgb[0];
          color[g * 4 + 1] = it.rgb[1];
          color[g * 4 + 2] = it.rgb[2];
          color[g * 4 + 3] = it.alpha;
          pxA[g] = it.px;
          g++;
        }
        x += adv;
      }
    }
    for (const name of ['aAnchor', 'aGlyph', 'aColor', 'aPx']) {
      const attr = geometry.getAttribute(name) as THREE.InstancedBufferAttribute;
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, g * attr.itemSize);
      attr.needsUpdate = true;
    }
    geometry.instanceCount = g;
  }

  if (!model) return null;
  return <mesh geometry={geometry} material={material} frustumCulled={false} renderOrder={10} raycast={() => null} />;
}
