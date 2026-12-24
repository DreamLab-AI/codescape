/**
 * Labels: a glyph atlas (CanvasTexture, built once) drawn as instanced
 * screen-aligned quads. What may be named is listed by mapLabels.ts, or in the
 * graph view by importance / distance²; at most 300 that do not collide are
 * drawn, focus and hover always.
 */
import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { whoIsHere } from '../presence';
import { useCs } from '../store';
import { useScene } from './context';
import { FLAG_HIGHLIGHT, FLAG_HOVER, FLAG_SELECTED } from './frameState';
import { labelScore, selectLabels, topK, type LabelCandidate } from './labelSelect';
import { clip, mapLabels, mapScale, MAX_CHARS, type LabelItem } from './mapLabels';

export const MAX_LABELS = 300;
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
  const { session, frame } = useScene();
  const model = useCs((s) => s.model);
  const actors = useCs((s) => s.actors);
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

  const chosen = useRef<LabelItem[]>([]);
  /** The model `chosen` indexes into: a delta renumbers the nodes. */
  const chosenFor = useRef<unknown>(null);
  const frameNo = useRef(0);
  const lastCam = useRef(new THREE.Matrix4());
  const lastFrame = useRef({ version: -1, w: 0, h: 0, hoverPlace: -1 });

  useFrame(() => {
    const m = frame.model;
    if (!m || m !== model) return;
    (material.uniforms.uViewport.value as THREE.Vector2).set(size.width, size.height);
    frameNo.current++;
    const was = lastFrame.current;
    const moved = !lastCam.current.equals(camera.matrixWorld) || was.version !== frame.version || was.w !== size.width || was.h !== size.height || was.hoverPlace !== frame.hoverPlace;
    const renumbered = chosenFor.current !== m;
    if (!moved && !renumbered) return;
    if (!renumbered && !frame.map && frameNo.current % 3) {
      // Choosing among a whole graph is dear: anchors follow now, and the choice
      // is made on a later frame, which has to come even if nothing else asks.
      invalidate();
    } else {
      lastCam.current.copy(camera.matrixWorld);
      lastFrame.current = { version: frame.version, w: size.width, h: size.height, hoverPlace: frame.hoverPlace };
      chosenFor.current = m;
      chosen.current = place(frame.map ? onMap() : inGraph());
    }
    writeInstances(chosen.current);
  });

  function onMap(): LabelItem[] {
    camera.updateMatrixWorld();
    return mapLabels({ ...frame, model: frame.model!, map: frame.map! } as Parameters<typeof mapLabels>[0], mapScale(camera as THREE.PerspectiveCamera, size.height), (t, px) => textWidth(atlas, t, px));
  }

  /** Those with room, best first. */
  function place(items: LabelItem[]): LabelItem[] {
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
      cands.push({ index, x, y: y - it.lift + h / 2 + below, w: textWidth(atlas, it.text, it.px) + 6, h: h + below, score: it.score, pinned: it.pinned, group: it.group, after: it.after });
    });
    return selectLabels(cands, { max: MAX_LABELS, width: size.width, height: size.height, cell: frame.map ? 6 : 14 }).map((k) => items[k]);
  }

  function inGraph(): LabelItem[] {
    const m = frame.model!;
    const cam = camera.position;
    const pinned = new Set<number>();
    if (frame.selectedIndex >= 0) pinned.add(frame.selectedIndex);
    if (frame.hoverIndex >= 0) pinned.add(frame.hoverIndex);
    for (const w of whoIsHere({ actors, presence: [], self: '' }, null, Date.now())) {
      const i = m.index.get(w.focus);
      if (i !== undefined) pinned.add(i);
    }
    const view = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const p = new THREE.Vector3();
    function* scored(): Generator<{ i: number; score: number }> {
      for (let k = 0; k < frame.drawnCount; k++) {
        const i = frame.drawn[k];
        if (frame.weight[i] < 0.6 || frame.alpha[i] < 0.5 || pinned.has(i)) continue;
        p.fromArray(frame.display, i * 3);
        if (!view.containsPoint(p)) continue;
        const imp = (frame.flags[i] & FLAG_HIGHLIGHT ? 2 : 0) + (m.tier[i] === 0 ? 1.5 : m.tier[i] === 1 ? 0.35 : 0) + (session.pipeline.buffers.centrality[i] || m.importance[i]);
        yield { i, score: labelScore(imp, p.distanceTo(cam)) };
      }
    }
    const best = [...[...pinned].map((i) => ({ i, score: Infinity })), ...topK(scored(), 1500)];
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
        alpha: Math.min(1, frame.weight[i] * 1.2) * (frame.alpha[i] < 1 && !marked ? 0.5 : 1),
        score,
        pinned: pinned.has(i),
      };
    });
  }

  function writeInstances(items: LabelItem[]): void {
    const anchor = geometry.getAttribute('aAnchor').array as Float32Array;
    const glyph = geometry.getAttribute('aGlyph').array as Float32Array;
    const color = geometry.getAttribute('aColor').array as Float32Array;
    const pxA = geometry.getAttribute('aPx').array as Float32Array;
    let g = 0;
    for (const it of items) {
      const at = it.node !== undefined ? it.node * 3 : -1;
      const scale = it.px / atlas.fontPx;
      let x = -textWidth(atlas, it.text, it.px) / 2;
      for (let k = 0; k < it.text.length && g < capacity; k++) {
        const gi = glyphIndex(it.text, k);
        const adv = atlas.advance[gi] * scale;
        if (it.text[k] !== ' ') {
          anchor[g * 3] = at >= 0 ? frame.display[at] : it.x;
          anchor[g * 3 + 1] = at >= 0 ? frame.display[at + 1] : it.y;
          anchor[g * 3 + 2] = at >= 0 ? frame.display[at + 2] : it.z;
          glyph[g * 4] = x;
          glyph[g * 4 + 1] = it.lift;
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
