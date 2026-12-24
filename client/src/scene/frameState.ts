/**
 * Per-frame derived render state, computed once per frame before any
 * component draws: smoothed positions (10 Hz frames → 60 fps), semantic-zoom
 * weights per region with members springing out of their aggregate, filter
 * visibility, focus+context styling and heat. Components read these arrays.
 */
import * as THREE from 'three';
import { FOREIGN_RGB, langRgb } from '../colours';
import { kHop, communityRgb, type GraphModel } from '../graph';
import { currentOrigins, mapOf, placeIndex } from '../map/estate';
import { ancestry, type EstateMap } from '../map/estateMap';
import type { Origin } from '../net/api';
import { frameVersion, tierIndex, type NodeBuffers } from '../protocol';
import { agentNodes } from '../presence';
import type { ColourBy, CsState } from '../store';
import { heatAt } from '../timeline';
import { MAP_CONTEXT_ALPHA, contextStyle, fileOpenness, regionZoom, springFactor, streamedWeight, zoomFromDistance } from './lod';

export const FLAG_SELECTED = 1;
export const FLAG_HOVER = 2;
export const FLAG_DESAT = 4;
export const FLAG_HIGHLIGHT = 8;
const RINGED = FLAG_SELECTED | FLAG_HOVER | FLAG_HIGHLIGHT;

/** A node with its file, and the files one link away, with what is in them. */
function linkedOnMap(model: GraphModel, map: EstateMap, i: number): Map<number, number> {
  const seeds = [i];
  if (model.tier[i] === 1) for (let k = map.symStart[i]; k < map.symStart[i + 1]; k++) seeds.push(map.symList[k]);
  const hop = kHop(model, seeds, 1, 60_000);
  for (const [j, h] of [...hop]) {
    const f = model.tier[j] === 2 ? model.parent[j] : j;
    if (f < 0 || model.tier[f] !== 1) continue;
    // A file is lit whole: with some of its symbols dimmed it would look holed.
    if (!hop.has(f)) hop.set(f, h);
    for (let k = map.symStart[f]; k < map.symStart[f + 1]; k++) if (!hop.has(map.symList[k])) hop.set(map.symList[k], h);
  }
  return hop;
}

/** The chosen folder with all it holds, and the folders it is in, stay lit. */
export function folderAlpha(map: EstateMap, place: number, selectionIn: number, hiddenRoots: readonly string[]): Float32Array {
  const lit = new Set(ancestry(map, place >= 0 ? place : selectionIn));
  const inside = new Uint8Array(map.places.length);
  const out = new Float32Array(map.places.length);
  map.places.forEach((p, k) => {
    inside[k] = k === place || (p.parent >= 0 && inside[p.parent]) ? 1 : 0;
    out[k] = !lit.size || lit.has(k) || inside[k] ? 1 : MAP_CONTEXT_ALPHA * 1.4;
    if (p.parent >= 0 ? out[p.parent] === 0 : hiddenRoots.includes(p.path)) out[k] = 0;
  });
  return out;
}

export class FrameState {
  model: GraphModel | null = null;
  n = 0;
  /** Smoothed live positions. */
  smooth = new Float32Array(0);
  /** Displayed positions after LOD springing. */
  display = new Float32Array(0);
  /** Tier visibility × filter visibility, 0..1 (size multiplier). */
  weight = new Float32Array(0);
  /** Focus+context opacity (1 or 0.15). */
  alpha = new Float32Array(0);
  flags = new Uint8Array(0);
  heat = new Float32Array(0);
  /** Live communities as last drawn. */
  community = new Uint32Array(0);
  /** A replayed moment is shown, not the live heat. */
  replaying = false;
  /** Visible after filters (1/0), before tier weight. */
  visible = new Uint8Array(0);
  /** Node indices in tier order (L0, then L1, then L2) so parents resolve first. */
  order = new Uint32Array(0);
  /** Per-node zoom (0..2) of its region. */
  zoom = new Float32Array(0);
  /** Region radius in world units per L0 index (0 for non-aggregates). */
  regionRadius = new Float32Array(0);
  /** k-hop neighbourhood of the focus (index → hop). */
  hop = new Map<number, number>();
  hasFocus = false;
  selectedIndex = -1;
  hoverIndex = -1;
  /** Global zoom from camera distance (0..2). */
  globalZoom = 0;
  sceneRadius = 400;
  centre = new THREE.Vector3();
  /** The map being shown, or null in the graph view. */
  map: EstateMap | null = null;
  /** How strongly each folder shows: 1, less beside the chosen one, 0 hidden. */
  placeAlpha: Float32Array = new Float32Array(0);
  /** The folder chosen, or -1. */
  place = -1;
  /** Files on the map: 0 a dot, 1 open with its symbols inside. */
  open = new Float32Array(0);
  /** Nodes to draw this frame, in drawing order: indices, `drawnCount` of them. */
  drawn = new Uint32Array(0);
  drawnCount = 0;
  /** Something is still gliding: another frame is needed. */
  animating = false;
  /** Folder under the pointer (index into `map.places`), -1 for none. */
  hoverPlace = -1;
  /** Radius that holds nearly every file, for the graph view's overview. */
  extent = 400;
  /** Selected and highlighted nodes: drawn on the map at any size. */
  private pinned: number[] = [];
  /** Files with a ring round them. */
  private ringed: number[] = [];
  private origins = new Map<number, Origin>();
  private colourBy: ColourBy = 'language';
  private lastView = new THREE.Matrix4();
  private lastHeight = 0;
  /** Bumped whenever display/weight/alpha/flags changed this frame. */
  version = 0;
  /** Bumped when the model (index space) changes. */
  modelVersion = -1;
  /** Community → rgb cache. */
  private palette = new Map<number, [number, number, number]>();
  private lastBufVersion = -1;
  private lastStateKey = '';
  private converging = true;
  private frameNo = 0;
  private lastRegionZoom = new Float32Array(0);
  private heatOverride: Map<number, number> | null = null;
  private heatOverrideAt = -1;
  /** Where agents are and have been, refreshed when the store's events change or every second. */
  private agents = new Set<number>();
  private agentsFrom: [unknown, unknown, unknown, unknown, number] = [null, null, null, null, 0];
  private agentsKey = '';

  private refreshAgents(s: CsState): void {
    const second = Math.floor(Date.now() / 1000);
    const [actors, presence, timeline, work, at] = this.agentsFrom;
    if (actors === s.actors && presence === s.presence && timeline === s.timeline && work === s.work && at === second) return;
    this.agentsFrom = [s.actors, s.presence, s.timeline, s.work, second];
    this.agents = agentNodes(s, Date.now());
    this.agentsKey = [...this.agents].join(',');
  }

  colour(c: number): [number, number, number] {
    let v = this.palette.get(c);
    if (!v) {
      v = communityRgb(c);
      this.palette.set(c, v);
    }
    return v;
  }

  /** A node's colour: its language or community, or grey when it is not the repository's own work. */
  nodeColour(i: number, community: number): [number, number, number] {
    if (this.origins.has(i)) return FOREIGN_RGB;
    if (this.colourBy === 'language') return langRgb(this.model!.snapshot.nodes[i].lang);
    return community === 0 ? FOREIGN_RGB : this.colour(community);
  }

  private resize(model: GraphModel, from: ArrayLike<number>): void {
    const n = model.n;
    const oldIndex = this.model?.index;
    const oldSmooth = this.smooth;
    this.model = model;
    this.n = n;
    this.smooth = new Float32Array(n * 3);
    this.display = new Float32Array(n * 3);
    this.weight = new Float32Array(n);
    this.open = new Float32Array(n);
    this.drawn = new Uint32Array(n);
    this.drawnCount = 0;
    this.alpha = new Float32Array(n).fill(1);
    this.flags = new Uint8Array(n);
    this.heat = new Float32Array(n);
    this.community = new Uint32Array(n);
    this.visible = new Uint8Array(n).fill(1);
    this.zoom = new Float32Array(n);
    this.regionRadius = new Float32Array(n);
    this.lastRegionZoom = new Float32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const j = oldIndex?.get(model.ids[i]);
      const src = j !== undefined ? oldSmooth : from;
      const k = j !== undefined ? j : i;
      this.smooth[i * 3] = src[k * 3];
      this.smooth[i * 3 + 1] = src[k * 3 + 1];
      this.smooth[i * 3 + 2] = src[k * 3 + 2];
    }
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => model.tier[a] - model.tier[b]);
    this.order = Uint32Array.from(order);
    this.lastStateKey = '';
    this.converging = true;
    this.computeExtent();
  }

  private computeExtent(): void {
    const n = this.n;
    if (!n) return;
    if (this.map) {
      const b = this.map.bounds;
      this.centre.set(b.x, b.y, 0);
      this.sceneRadius = Math.max(1, b.r);
      this.extent = this.sceneRadius;
      return;
    }
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let i = 0; i < n; i++) {
      cx += this.smooth[i * 3];
      cy += this.smooth[i * 3 + 1];
      cz += this.smooth[i * 3 + 2];
    }
    cx /= n;
    cy /= n;
    cz /= n;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const dx = this.smooth[i * 3] - cx;
      const dy = this.smooth[i * 3 + 1] - cy;
      const dz = this.smooth[i * 3 + 2] - cz;
      s2 += dx * dx + dy * dy + dz * dz;
    }
    this.centre.set(cx, cy, cz);
    this.sceneRadius = Math.max(1, Math.sqrt(s2 / n) * 1.6);
    // Region radii: RMS spread of members around their aggregate.
    const m = this.model!;
    const sum = new Float64Array(n);
    const cnt = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      const r = m.region[i];
      if (r < 0 || r === i) continue;
      const dx = this.smooth[i * 3] - this.smooth[r * 3];
      const dy = this.smooth[i * 3 + 1] - this.smooth[r * 3 + 1];
      const dz = this.smooth[i * 3 + 2] - this.smooth[r * 3 + 2];
      sum[r] += dx * dx + dy * dy + dz * dz;
      cnt[r]++;
    }
    for (let i = 0; i < n; i++) if (m.tier[i] === 0) this.regionRadius[i] = cnt[i] ? Math.sqrt(sum[i] / cnt[i]) * 1.4 : this.sceneRadius * 0.05;
    // Nearly every file has to fit an overview; a few strays need not.
    const reach: number[] = [];
    for (let i = 0; i < n; i++) if (m.tier[i] < 2) reach.push(Math.hypot(this.smooth[i * 3] - cx, this.smooth[i * 3 + 1] - cy, this.smooth[i * 3 + 2] - cz));
    reach.sort((a, b) => a - b);
    this.extent = Math.max(1, reach[Math.floor(reach.length * 0.97)] ?? 1);
  }

  /**
   * Advance one frame. Returns true when anything visible changed.
   * `camera` and `viewportHeight` drive per-region zoom.
   */
  update(s: CsState, buffers: NodeBuffers, camera: THREE.PerspectiveCamera, viewportHeight: number, dt: number, controlsTarget: THREE.Vector3): boolean {
    const model = s.model;
    if (!model) return false;
    const map = s.view === 'map' ? mapOf(s) : null;
    const remapped = map !== this.map;
    const switched = (map === null) !== (this.map === null);
    this.map = map;
    if (model.index === this.model?.index) {
      this.model = model; // only attributes changed; the state key below repaints
      // Between the two views nothing corresponds: jump, do not glide.
      if (switched) this.smooth.set((map ? map.pos : buffers.positions).subarray(0, this.smooth.length));
      if (remapped) this.computeExtent();
    } else {
      this.resize(model, map ? map.pos : buffers.positions);
      this.modelVersion++;
    }
    const origins = currentOrigins(s);
    const repaint = remapped || origins !== this.origins || s.colourBy !== this.colourBy;
    if (repaint) {
      this.origins = origins;
      this.colourBy = s.colourBy;
      this.lastStateKey = '';
      this.converging = true;
    }
    this.frameNo++;
    const n = this.n;
    let changed = false;

    // 1. Smooth toward the latest frame.
    const bv = frameVersion(buffers);
    if (bv !== this.lastBufVersion) {
      this.lastBufVersion = bv;
      // On the map a frame only brings heat and communities.
      if (map) changed = true;
      else this.converging = true;
    }
    let arrived = false;
    if (this.converging) {
      const f = springFactor(dt, 0.07);
      const tgt = map ? map.pos : buffers.positions;
      let maxd = 0;
      const lim = Math.min(n * 3, tgt.length);
      for (let k = 0; k < lim; k++) {
        const d = tgt[k] - this.smooth[k];
        this.smooth[k] += d * f;
        const ad = d < 0 ? -d : d;
        if (ad > maxd) maxd = ad;
      }
      if (maxd < this.sceneRadius * 1e-5) {
        this.converging = false;
        arrived = !map;
      }
      changed = true;
    }
    // Where a layout came to rest is measured at once, and drawn once more: the
    // camera runs before this and no later frame may come to tell it.
    this.animating = this.converging || arrived;
    if (!map && (arrived || this.frameNo % 60 === 1)) this.computeExtent();

    // 2. Focus / filters / timeline: recompute only when their inputs change.
    const sel = s.selection !== null ? (model.index.get(s.selection) ?? -1) : -1;
    const hov = s.hover !== null ? (model.index.get(s.hover) ?? -1) : -1;
    const timelineT = s.timeline.mode === 'live' ? null : s.timeline.t;
    this.refreshAgents(s);
    const work = s.work?.data ?? null;
    const stateKey = `${this.agentsKey}|${work ? `${work.id}:${work.to_ms}:${work.steps.length}:${work.files.length}` : ''}|${s.tierMode}|${s.currentTier}|${s.modelVersion}|${sel}|${hov}|${s.focusHops}|${map ? s.place : ''}|${s.highlight ? s.highlight.ids.length + ':' + s.highlight.command : ''}|${s.filter.langs.join(',')}|${s.filter.community}|${s.filter.hideTests}|${s.filter.hideForeign}|${s.filter.hiddenRoots.join(',')}|${timelineT === null ? 'live' : Math.round(timelineT / 250)}`;
    if (stateKey !== this.lastStateKey) {
      this.lastStateKey = stateKey;
      this.selectedIndex = sel;
      this.hoverIndex = hov;
      const seeds: number[] = sel >= 0 ? [sel] : [];
      const place = map ? placeIndex(s, map) : -1;
      this.place = place;
      if (map) this.placeAlpha = folderAlpha(map, place, sel >= 0 ? map.placeOf[sel] : -1, s.filter.hiddenRoots);
      if (map) this.hop = sel >= 0 && place < 0 ? linkedOnMap(model, map, sel) : new Map();
      else this.hop = seeds.length ? kHop(model, seeds, s.focusHops, 60_000) : new Map();
      // Which folders are the selected one or inside it.
      const within = map && place >= 0 ? new Uint8Array(map.places.length) : null;
      if (within) for (let k = place; k < within.length; k++) within[k] = k === place || (map!.places[k].parent >= 0 && within[map!.places[k].parent]) ? 1 : 0;
      this.pinned = [];
      this.ringed = [];
      const hl = new Set<number>();
      if (s.highlight) {
        for (const id of [...s.highlight.ids, ...s.highlight.path]) {
          const i = model.index.get(id);
          if (i !== undefined) {
            hl.add(i);
            if (!this.hop.has(i)) this.hop.set(i, 0);
          }
        }
      }
      // The files an agent worked on stay lit, whole, and the rest steps back.
      for (const f of work?.files ?? []) {
        const i = model.index.get(f.node);
        if (i === undefined) continue;
        this.hop.set(i, 0);
        if (map) for (let k = map.symStart[i]; k < map.symStart[i + 1]; k++) this.hop.set(map.symList[k], 0);
      }
      this.hasFocus = this.hop.size > 0;
      const langs = s.filter.langs;
      const nodes = model.snapshot.nodes;
      const hiddenRoot = new Uint8Array(model.roots.length);
      for (const name of s.filter.hiddenRoots) {
        const k = model.roots.indexOf(name);
        if (k >= 0) hiddenRoot[k] = 1;
      }
      for (let i = 0; i < n; i++) {
        let vis = 1;
        const nd = nodes[i];
        if (langs.length && model.tier[i] !== 0 && !langs.includes(nd.lang)) vis = 0;
        if (s.filter.community !== null && model.tier[i] !== 0 && buffers.community[i] !== s.filter.community) vis = 0;
        if (s.filter.hideTests && model.isTest[i]) vis = 0;
        if (s.filter.hideForeign && origins.has(i)) vis = 0;
        if (model.root[i] >= 0 && hiddenRoot[model.root[i]]) vis = 0;
        if (timelineT !== null) {
          const added = s.addedAt[nd.id];
          if (added !== undefined && added > timelineT) vis = 0;
        }
        this.visible[i] = vis;
        const cs = contextStyle(this.hasFocus, this.hop.get(i), s.focusHops);
        const outside = within !== null && !(map!.placeOf[i] >= 0 && within[map!.placeOf[i]]);
        this.alpha[i] = map && (outside || cs.alpha < 1) ? MAP_CONTEXT_ALPHA : cs.alpha;
        let fl = cs.desaturate ? FLAG_DESAT : 0;
        if (i === sel) fl |= FLAG_SELECTED;
        if (i === hov) fl |= FLAG_HOVER;
        if (hl.has(i)) fl |= FLAG_HIGHLIGHT;
        this.flags[i] = fl;
        if (fl & (FLAG_SELECTED | FLAG_HIGHLIGHT) && model.tier[i] !== 0) this.pinned.push(i);
        if (fl & RINGED && model.tier[i] === 1) this.ringed.push(i);
      }
      if (timelineT !== null) {
        this.heatOverride = heatAt(s.presence, timelineT);
        this.heatOverrideAt = timelineT;
      } else {
        this.heatOverride = null;
        this.heatOverrideAt = -1;
      }
      changed = true;
    }

    // 3. Heat (live from frames, or replayed).
    this.replaying = this.heatOverride !== null;
    if (changed) this.community.set(buffers.community.subarray(0, n));
    if (this.heatOverride && this.heatOverrideAt >= 0) {
      this.heat.fill(0);
      this.heatOverride.forEach((h, id) => {
        const i = model.index.get(id);
        if (i !== undefined) this.heat[i] = h;
      });
    } else if (changed) {
      this.heat.set(buffers.heat.subarray(0, n));
    }

    if (map) return this.showMap(map, camera, viewportHeight, changed);

    // 4. Semantic zoom per region.
    const dist = camera.position.distanceTo(controlsTarget);
    this.globalZoom = s.tierMode === 'auto' ? zoomFromDistance(dist, this.sceneRadius) : s.tierMode === 'l0' ? 0 : s.tierMode === 'l1' ? 1 : 2;
    const fovScale = viewportHeight / 2 / Math.tan((camera.fov * Math.PI) / 360);
    const tmp = new THREE.Vector3();
    let zoomChanged = false;
    for (const i of this.order) {
      if (model.tier[i] !== 0) break; // the order is by tier
      let z: number;
      if (s.tierMode !== 'auto') z = this.globalZoom;
      else {
        tmp.set(this.smooth[i * 3], this.smooth[i * 3 + 1], this.smooth[i * 3 + 2]);
        const d = Math.max(1e-3, tmp.distanceTo(camera.position));
        z = regionZoom((this.regionRadius[i] * fovScale) / d);
      }
      if (Math.abs(z - this.lastRegionZoom[i]) > 1e-3) {
        this.lastRegionZoom[i] = z;
        zoomChanged = true;
      }
      this.zoom[i] = z;
    }
    if (!changed && !zoomChanged) return false;

    // 5. Display positions & weights, parents first. A region may only open as
    // far as the server streams (View tier, plus the focused file's symbols);
    // deeper nodes stay collapsed into their parent instead of sitting at
    // stale seed positions. The demo streams everything.
    let streamTier = s.demo ? 2 : tierIndex(s.tierMode === 'auto' ? s.currentTier : s.tierMode);
    if (s.tierMode === 'auto' && this.agents.size) streamTier = streamTier || 1;
    let focusFile = -1;
    if (sel >= 0) {
      let j = sel;
      while (j >= 0 && model.tier[j] > 1) j = model.parent[j];
      if (j >= 0 && model.tier[j] === 1) focusFile = j;
    }
    const order = this.order;
    let drawn = 0;
    for (let k = 0; k < n; k++) {
      const i = order[k];
      const t = model.tier[i];
      const r = model.region[i];
      const z = r >= 0 ? this.zoom[r] : this.globalZoom;
      this.zoom[i] = z;
      const w = streamedWeight(t, z, streamTier, model.parent[i] === focusFile);
      const vis = this.visible[i];
      // Selected / highlighted nodes stay open regardless of zoom.
      const pinned = (this.flags[i] & (FLAG_SELECTED | FLAG_HIGHLIGHT)) !== 0 || (model.tier[i] <= streamTier && this.agents.has(model.ids[i]));
      const ww = pinned ? 1 : w;
      this.weight[i] = vis ? ww : 0;
      if (this.weight[i] > 0.01) this.drawn[drawn++] = i;
      const p = model.parent[i];
      const a = i * 3;
      if (t === 0 || p < 0 || ww >= 0.999) {
        this.display[a] = this.smooth[a];
        this.display[a + 1] = this.smooth[a + 1];
        this.display[a + 2] = this.smooth[a + 2];
      } else {
        const b = p * 3;
        this.display[a] = this.display[b] + (this.smooth[a] - this.display[b]) * ww;
        this.display[a + 1] = this.display[b + 1] + (this.smooth[a + 1] - this.display[b + 1]) * ww;
        this.display[a + 2] = this.display[b + 2] + (this.smooth[a + 2] - this.display[b + 2]) * ww;
      }
    }
    this.drawnCount = drawn;
    this.version++;
    return true;
  }

  /**
   * The map: every file in sight is a dot, one large enough on screen opens to
   * show its symbols, and nothing else is looked at. So the cost follows what is
   * on screen, not the size of the estate.
   */
  private showMap(map: EstateMap, camera: THREE.PerspectiveCamera, viewportHeight: number, changed: boolean): boolean {
    camera.updateMatrixWorld();
    const view = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (!changed && view.equals(this.lastView) && viewportHeight === this.lastHeight) return false;
    this.lastView.copy(view);
    this.lastHeight = viewportHeight;
    const e = view.elements;
    const scale = viewportHeight / 2 / Math.tan((camera.fov * Math.PI) / 360);
    const halfH = viewportHeight / 2;
    const halfW = halfH * camera.aspect;
    const { smooth, weight, open, visible, drawn } = this;
    if (changed) this.display.set(smooth);
    weight.fill(0);
    open.fill(0);
    let count = 0;
    const show = (i: number, w: number) => {
      if (weight[i] === 0) drawn[count++] = i;
      weight[i] = Math.max(weight[i], w);
    };
    const opened: number[] = [];
    const look = (f: number) => {
      if (!visible[f]) return;
      const x = smooth[f * 3];
      const y = smooth[f * 3 + 1];
      const z = smooth[f * 3 + 2];
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (w <= 1e-6) return;
      const px = (map.radius[f] * scale) / w;
      if (Math.abs(e[0] * x + e[4] * y + e[8] * z + e[12]) > w * (1 + px / halfW) || Math.abs(e[1] * x + e[5] * y + e[9] * z + e[13]) > w * (1 + px / halfH)) return;
      show(f, 1);
      open[f] = fileOpenness(px);
      if (open[f] > 0) opened.push(f);
    };
    for (const f of map.files) if (!(this.flags[f] & RINGED)) look(f);
    // The marked ones last, or their neighbours would be painted over the ring.
    for (const f of this.ringed) look(f);
    // After every file, so symbols are painted over the one they are in.
    for (const f of opened) {
      for (let k = map.symStart[f]; k < map.symStart[f + 1]; k++) if (visible[map.symList[k]]) show(map.symList[k], open[f]);
    }
    for (const i of this.pinned) if (map.radius[i] > 0) show(i, 1);
    this.drawnCount = count;
    this.version++;
    return true;
  }
}
