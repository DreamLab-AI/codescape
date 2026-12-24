/** What is written on the map: repositories with their size, then folders, files and symbols as they grow. */
import * as THREE from 'three';
import { short } from '../colours';
import type { GraphModel } from '../graph';
import type { EstateMap, Place } from '../map/estateMap';
import { FLAG_HIGHLIGHT, FLAG_HOVER, FLAG_SELECTED } from './frameState';

export interface LabelItem {
  text: string;
  /** World anchor. */
  x: number;
  y: number;
  z: number;
  /** The middle of the text is this far above the anchor, in px. */
  lift: number;
  px: number;
  rgb: readonly [number, number, number];
  alpha: number;
  /** Higher is placed first. */
  score: number;
  pinned?: boolean;
  /** The node it names, whose place it follows. */
  node?: number;
  /** Extra room kept free under it, in px, for the label that comes `after`. */
  below?: number;
  /** Width kept free, in px, when that label is wider than this one. */
  wide?: number;
  /** At most one label of a group is placed: the same name in another spot. */
  group?: string;
  /** Printed only with the label of this group before it. */
  after?: string;
  /** It may move this far sideways, in px, to clear a panel or an edge. */
  slide?: number;
  /** What it is from one frame to the next. */
  key: string;
  /** No name tag may cover it. */
  firm?: boolean;
}

/** What the labels need to know of the frame. */
export interface LabelFrame {
  model: GraphModel;
  map: EstateMap;
  display: Float32Array;
  weight: Float32Array;
  alpha: Float32Array;
  open: Float32Array;
  flags: Uint8Array;
  drawn: Uint32Array;
  drawnCount: number;
  placeAlpha: Float32Array;
  place: number;
  hoverPlace: number;
}

export const MAX_CHARS = 48;
/** Radii in px from which a folder, a file and a symbol are named. */
const NAMED = { folder: 30, file: 9, symbol: 7 };
/** A name beside the chosen folder is dimmed, but still to be read. */
const DIMMEST = 0.65;

const WHITE = [0.95, 0.97, 1] as const;
const FOLDER = [0.72, 0.8, 0.94] as const;
const FILE = [0.86, 0.89, 0.94] as const;
const DIM = [0.6, 0.67, 0.78] as const;
const CHOSEN = [1, 0.93, 0.7] as const;

export function clip(text: string, max = MAX_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const files = (n: number) => `${n.toLocaleString('en-GB')} ${n === 1 ? 'file' : 'files'}`;
export const lines = (n: number) => `${short(n)} ${n === 1 ? 'line' : 'lines'}`;
export const placeStats = (p: Place): string => `${lines(p.lines)} · ${files(p.fileCount)}`;

/** `pxPerUnit`: screen pixels per world unit at a point of the map. `width`: of a text at a font size. */
export function mapLabels(f: LabelFrame, pxPerUnit: (x: number, y: number) => number, width: (text: string, px: number) => number): LabelItem[] {
  const { model, map } = f;
  const nodes = model.snapshot.nodes;
  const out: LabelItem[] = [];
  map.places.forEach((p, k) => {
    if (!f.placeAlpha[k]) return;
    const alpha = Math.max(DIMMEST, f.placeAlpha[k]);
    const r = p.r * pxPerUnit(p.x, p.y);
    const picked = k === f.place || k === f.hoverPlace;
    if (p.depth === 0) {
      const group = `p${k}`;
      const px = r > 90 ? 18 : 15;
      const rgb = picked ? CHOSEN : WHITE;
      const size = placeStats(p);
      const name = { text: clip(p.path === '.' ? 'files at the root' : p.name), z: 0, x: p.x, px, rgb, alpha, group, below: 16, wide: width(size, 11.5), score: 1e6 + r, pinned: picked, firm: true, slide: r };
      const stats = { text: size, z: 0, x: p.x, px: 11.5, rgb: picked ? CHOSEN : DIM, alpha, after: group, score: 1e6 + r, firm: true };
      // Above the disc; below it when a neighbour's name is there already.
      out.push({ ...name, key: `${p.path}^`, y: p.y + p.r, lift: 24 }, { ...stats, key: `${p.path}^#`, y: p.y + p.r, lift: 9 });
      out.push({ ...name, key: `${p.path}_`, y: p.y - p.r, lift: -13 }, { ...stats, key: `${p.path}_#`, y: p.y - p.r, lift: -28 });
    } else if (r > NAMED.folder || picked) {
      const px = p.depth === 1 ? 13.5 : 12.5;
      let text = clip(p.name, 30);
      // A name much wider than its disc would be read as its neighbour's.
      if (!picked && width(text, px) > r * 2.3) text = clip(p.name.slice(p.name.lastIndexOf('/') + 1), 30);
      if (!picked && width(text, px) > r * 2.3) return;
      out.push({ text: k === f.hoverPlace ? `${text} · ${placeStats(p)}` : text, x: p.x, y: p.y + p.r, z: 0, lift: 0, px, rgb: picked ? CHOSEN : FOLDER, alpha, score: 1e4 / (p.depth + 1) + r, pinned: picked, group: `p${k}`, key: p.path });
    }
  });
  const marked = FLAG_SELECTED | FLAG_HOVER | FLAG_HIGHLIGHT;
  for (let d = 0; d < f.drawnCount; d++) {
    const i = f.drawn[d];
    const flags = f.flags[i] & marked;
    const [x, y, z] = [f.display[i * 3], f.display[i * 3 + 1], f.display[i * 3 + 2]];
    const r = map.radius[i] * pxPerUnit(x, y);
    const file = model.tier[i] === 1;
    if (!flags && (r < (file ? NAMED.file : NAMED.symbol) || f.alpha[i] < 0.5 || f.weight[i] < 0.6)) continue;
    const pinned = (flags & (FLAG_SELECTED | FLAG_HOVER)) !== 0;
    const px = (file ? 12 : 11) + (pinned ? 2 : 0);
    let text = clip(nodes[i].label);
    if (flags & FLAG_HOVER && file) text = `${text} · ${lines(nodes[i].size)}`;
    // In its dot when there is room, over the top when symbols are, or else under it.
    const fits = width(text, px) < r * 1.9;
    // A name far wider than its dot lies over others: pointing at the dot gives it.
    if (!flags && r < 22 && width(text, px) > r * 5) continue;
    const lift = f.open[i] > 0.3 ? r + 8 : fits ? 0 : -(Math.max(r, 5) + 9);
    out.push({ node: i, text, x, y, z, lift, px, rgb: flags ? CHOSEN : file ? FILE : DIM, alpha: flags ? 1 : f.alpha[i], score: (flags ? 5e3 : 0) + r, pinned, key: `n${model.ids[i]}` });
  }
  return out;
}

/** Screen pixels per world unit at map points, for one camera. */
export function mapScale(cam: THREE.PerspectiveCamera, height: number): (x: number, y: number) => number {
  const e = cam.matrixWorldInverse.elements;
  const k = height / 2 / Math.tan((cam.fov * Math.PI) / 360);
  return (x, y) => k / Math.max(1e-6, -(e[2] * x + e[6] * y + e[14]));
}
