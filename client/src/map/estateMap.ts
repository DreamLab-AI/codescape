/**
 * The map: every folder a disc inside its parent's, every file a dot whose area
 * is its length, every symbol a dot inside its file. It is worked out from paths
 * and sizes alone, so a repository looks the same tomorrow, and an edit moves
 * only the folder it is in.
 */
import type { GraphModel } from '../graph';
import type { Lang } from '../protocol';
import { enclose, pack, type Circle } from './pack';

export interface Place extends Circle {
  /** Repository-relative path. */
  path: string;
  /** Shown name; folders that hold only one folder are joined (`src/app`). */
  name: string;
  /** 0 for a top-level directory (a repository in an estate). */
  depth: number;
  /** Index of the place it is in, -1 at the top. */
  parent: number;
  children: number[];
  /** Files directly in it, as node indices, largest first. */
  files: number[];
  /** Files in it and everything below. */
  fileCount: number;
  lines: number;
  /** Lines that are vendored, minified or generated. */
  foreignLines: number;
  /** Lines written here, by language, most first. */
  langs: [Lang, number][];
}

export interface EstateMap {
  places: Place[];
  /** Path → index into `places`. A joined folder answers to each of its paths. */
  byPath: Map<string, number>;
  /** Innermost place of each node, -1 when it has none. */
  placeOf: Int32Array;
  /** Where every node goes (x, y, 0). */
  pos: Float32Array;
  /** World radius of every file and symbol; 0 for the rest. */
  radius: Float32Array;
  /** Symbols of each file, as CSR over node indices, in source order. */
  symStart: Uint32Array;
  symList: Uint32Array;
  /** File node indices, in drawing order. */
  files: Uint32Array;
  /** The circle round everything. */
  bounds: Circle;
}

/** Room round each circle, as a share of its radius plus a little. */
const GAP = { file: 0.5, folder: 0.05, top: 0.1 };
/** Wider than tall: the free part of a desktop window. */
const ASPECT = 1.3;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/**
 * Radius for a file of `lines` lines. Area follows length, in steps of about an
 * eighth: a file being edited keeps its size, so the map does not shuffle.
 */
export function fileRadius(lines: number): number {
  const r = Math.sqrt(Math.max(lines, 12));
  const step = Math.log(1.06);
  return Math.exp(Math.round(Math.log(r) / step) * step);
}

interface Folder {
  path: string;
  name: string;
  dirs: Map<string, Folder>;
  files: number[];
  /** Paths of the folders joined into this one. */
  joined: string[];
}

function folderTree(model: GraphModel): Folder {
  const root: Folder = { path: '', name: '', dirs: new Map(), files: [], joined: [] };
  const nodes = model.snapshot.nodes;
  for (let i = 0; i < model.n; i++) {
    const path = nodes[i].path;
    if (model.tier[i] !== 1 || !path) continue;
    let at = root;
    let from = 0;
    // Files at the root belong to the `.` directory, as on the server.
    if (!path.includes('/')) {
      let dot = root.dirs.get('.');
      if (!dot) root.dirs.set('.', (dot = { path: '.', name: '.', dirs: new Map(), files: [], joined: [] }));
      at = dot;
    }
    for (let cut = path.indexOf('/'); cut >= 0; cut = path.indexOf('/', from)) {
      const name = path.slice(from, cut);
      let next = at.dirs.get(name);
      if (!next) at.dirs.set(name, (next = { path: path.slice(0, cut), name, dirs: new Map(), files: [], joined: [] }));
      at = next;
      from = cut + 1;
    }
    at.files.push(i);
  }
  return root;
}

/** Join a folder that holds nothing but one folder with it. Top-level ones keep their name. */
function joinChains(f: Folder, depth: number): Folder {
  if (depth > 1) {
    while (f.files.length === 0 && f.dirs.size === 1) {
      const [only] = f.dirs.values();
      f = { ...only, name: `${f.name}/${only.name}`, joined: [...f.joined, f.path] };
    }
  }
  return { ...f, dirs: new Map([...f.dirs].map(([k, d]) => [k, joinChains(d, depth + 1)])) };
}

/** `foreign`: node indices of files that are not the repository's own work. */
export function buildEstateMap(model: GraphModel, foreign: ReadonlySet<number>): EstateMap {
  const { n } = model;
  const nodes = model.snapshot.nodes;
  const pos = new Float32Array(n * 3);
  const radius = new Float32Array(n);
  const placeOf = new Int32Array(n).fill(-1);
  const places: Place[] = [];
  const byPath = new Map<string, number>();
  const local = new Map<number, Circle>();

  const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  /** Lay out a folder round its own centre; returns its index. Members keep local coordinates. */
  const layOut = (f: Folder, depth: number, parent: number): number => {
    const me = places.length;
    const place: Place = { path: f.path, name: f.name, depth, parent, children: [], files: [], fileCount: 0, lines: 0, foreignLines: 0, langs: [], x: 0, y: 0, r: 0 };
    places.push(place);
    byPath.set(f.path, me);
    for (const p of f.joined) byPath.set(p, me);
    const langs = new Map<Lang, number>();
    const members: { c: Circle; key: string }[] = [];
    for (const d of f.dirs.values()) {
      const k = layOut(d, depth + 1, me);
      const child = places[k];
      place.children.push(k);
      place.fileCount += child.fileCount;
      place.lines += child.lines;
      place.foreignLines += child.foreignLines;
      for (const [l, v] of child.langs) langs.set(l, (langs.get(l) ?? 0) + v);
      members.push({ c: { x: 0, y: 0, r: child.r * (1 + GAP.folder) + 1 }, key: child.path });
      local.set(-1 - k, members[members.length - 1].c);
    }
    for (const i of f.files) {
      const { size, lang, path } = nodes[i];
      placeOf[i] = me;
      place.fileCount++;
      place.lines += size;
      if (foreign.has(i)) place.foreignLines += size;
      else langs.set(lang, (langs.get(lang) ?? 0) + size);
      radius[i] = fileRadius(size);
      const c = { x: 0, y: 0, r: radius[i] + GAP.file * 3 };
      members.push({ c, key: path! });
      local.set(i, c);
    }
    place.files = [...f.files].sort((a, b) => nodes[b].size - nodes[a].size || byName(nodes[a].path!, nodes[b].path!));
    place.children.sort((a, b) => places[b].lines - places[a].lines || byName(places[a].path, places[b].path));
    place.langs = [...langs].sort((a, b) => b[1] - a[1] || byName(a[0], b[0]));
    members.sort((a, b) => b.c.r - a.c.r || byName(a.key, b.key));
    const circles = members.map((m) => m.c);
    pack(circles);
    const round = enclose(circles);
    for (const c of circles) {
      c.x -= round.x;
      c.y -= round.y;
    }
    // Room at the top for the folder's name.
    place.r = round.r * 1.04 + 2;
    return me;
  };

  const tree = joinChains(folderTree(model), 0);
  const tops = [...tree.dirs.values()].map((d) => layOut(d, 0, -1)).sort((a, b) => places[b].r - places[a].r || byName(places[a].path, places[b].path));
  const widest = tops.length ? places[tops[0]].r : 0;
  // A small one gets room for its name, unless there are too many to name.
  const named = Math.min(0.25, 0.9 / Math.sqrt(tops.length || 1));
  const outer = tops.map((k) => ({ x: 0, y: 0, r: Math.max(places[k].r * (1 + GAP.top) + widest * 0.04, widest * named) }));
  pack(outer, ASPECT);
  tops.forEach((k, j) => {
    places[k].x = outer[j].x;
    places[k].y = outer[j].y;
  });

  // Local to world, parents first (a parent always has the lower index).
  for (let k = 0; k < places.length; k++) {
    const p = places[k];
    if (p.parent >= 0) {
      const c = local.get(-1 - k)!;
      p.x = places[p.parent].x + c.x;
      p.y = places[p.parent].y + c.y;
    }
    for (const i of p.files) {
      const c = local.get(i)!;
      pos[i * 3] = p.x + c.x;
      pos[i * 3 + 1] = p.y + c.y;
    }
  }

  // Symbols: a sunflower inside their file.
  const symStart = new Uint32Array(n + 1);
  const fileOf = (i: number): number => {
    let j = model.parent[i];
    for (let g = 0; g < 8 && j >= 0 && model.tier[j] !== 1; g++) j = model.parent[j];
    return j >= 0 && model.tier[j] === 1 ? j : -1;
  };
  const owner = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (model.tier[i] !== 2) continue;
    owner[i] = fileOf(i);
    if (owner[i] >= 0) symStart[owner[i] + 1]++;
  }
  for (let i = 0; i < n; i++) symStart[i + 1] += symStart[i];
  const symList = new Uint32Array(symStart[n]);
  const fill = symStart.slice(0, n);
  for (let i = 0; i < n; i++) if (owner[i] >= 0) symList[fill[owner[i]]++] = i;
  const files: number[] = [];
  for (const p of places) files.push(...p.files);
  for (const f of files) {
    const syms = symList.subarray(symStart[f], symStart[f + 1]);
    syms.sort((a, b) => (nodes[a].span?.start_line ?? 0) - (nodes[b].span?.start_line ?? 0) || model.ids[a] - model.ids[b]);
    const m = syms.length;
    const room = radius[f] * 0.86;
    const r = Math.min(radius[f] * 0.24, (room / Math.sqrt(m || 1)) * 0.8);
    for (let k = 0; k < m; k++) {
      const i = syms[k];
      const d = (room - r) * Math.sqrt((k + 0.5) / m);
      pos[i * 3] = pos[f * 3] + Math.cos(k * GOLDEN) * d;
      pos[i * 3 + 1] = pos[f * 3 + 1] - Math.sin(k * GOLDEN) * d;
      radius[i] = r;
      placeOf[i] = placeOf[f];
    }
  }

  // A directory node stands at its disc; a package from outside, among the files that use it.
  for (let i = 0; i < n; i++) {
    if (model.tier[i] === 0) {
      const k = byPath.get(nodes[i].path ?? nodes[i].label);
      if (k !== undefined) {
        pos[i * 3] = places[k].x;
        pos[i * 3 + 1] = places[k].y;
        placeOf[i] = k;
      }
    } else if (model.tier[i] === 2 && owner[i] < 0) {
      let x = 0;
      let y = 0;
      let c = 0;
      for (let a = model.adjStart[i]; a < model.adjStart[i + 1]; a++) {
        const j = model.adjList[a];
        if (radius[j] === 0) continue;
        x += pos[j * 3];
        y += pos[j * 3 + 1];
        c++;
      }
      if (c) {
        pos[i * 3] = x / c;
        pos[i * 3 + 1] = y / c;
        radius[i] = 4;
      }
    }
  }
  const bounds = enclose(tops.map((k) => places[k]));
  return { places, byPath, placeOf, pos, radius, symStart, symList, files: Uint32Array.from(files), bounds };
}

/** The place whose disc holds world point (x, y), the innermost one, or -1. */
export function placeAt(map: EstateMap, x: number, y: number): number {
  const inside = (k: number) => Math.hypot(map.places[k].x - x, map.places[k].y - y) <= map.places[k].r;
  let at = map.places.findIndex((p, k) => p.depth === 0 && inside(k));
  while (at >= 0) {
    const next = map.places[at].children.find(inside);
    if (next === undefined) break;
    at = next;
  }
  return at;
}

/**
 * The file at world point (x, y), or the symbol in it when it is `open`; -1 for
 * none. Worked out rather than read back from the GPU, which would stall it on
 * every move of the pointer.
 */
export function nodeAt(map: EstateMap, x: number, y: number, seen: (i: number) => boolean, open: (file: number) => boolean): number {
  const k = placeAt(map, x, y);
  if (k < 0) return -1;
  const on = (i: number) => map.radius[i] > 0 && Math.hypot(map.pos[i * 3] - x, map.pos[i * 3 + 1] - y) <= map.radius[i] && seen(i);
  const file = map.places[k].files.find(on);
  if (file === undefined) return -1;
  if (open(file)) for (let s = map.symStart[file]; s < map.symStart[file + 1]; s++) if (on(map.symList[s])) return map.symList[s];
  return file;
}

/** The places from the top down to `k`. */
export function ancestry(map: EstateMap, k: number): number[] {
  const out: number[] = [];
  for (let at = k; at >= 0; at = map.places[at].parent) out.unshift(at);
  return out;
}

export interface PlaceLink {
  /** Indices into `places`: `from` depends on `to`. */
  from: number;
  to: number;
  count: number;
}

/**
 * Imports between folders, seen from `at` (-1 for the whole map): those between
 * its own parts, and those that cross its edge, with the far end shown as the
 * largest folder that does not hold `at` too. Most first.
 */
export function placeLinks(map: EstateMap, model: GraphModel, at: number): PlaceLink[] {
  const { places, placeOf } = map;
  const counts = new Map<number, PlaceLink>();
  const chains = new Map<number, number[]>();
  const chain = (k: number) => {
    let c = chains.get(k);
    if (!c) chains.set(k, (c = ancestry(map, k)));
    return c;
  };
  const depth = at < 0 ? -1 : places[at].depth;
  for (let e = 0; e < model.fileImports.length; e += 2) {
    const s = placeOf[model.fileImports[e]];
    const t = placeOf[model.fileImports[e + 1]];
    if (s < 0 || t < 0 || s === t) continue;
    const cs = chain(s);
    const ct = chain(t);
    const sIn = at < 0 || cs[depth] === at;
    const tIn = at < 0 || ct[depth] === at;
    if (!sIn && !tIn) continue;
    let common = 0;
    while (common < cs.length && common < ct.length && cs[common] === ct[common]) common++;
    let from: number | undefined;
    let to: number | undefined;
    if (sIn && tIn) {
      // Only between direct parts: what happens deeper shows when you go there.
      if (common !== depth + 1) continue;
      from = cs[common];
      to = ct[common];
    } else if (sIn) {
      from = at;
      to = ct[common];
    } else {
      from = cs[common];
      to = at;
    }
    if (from === undefined || to === undefined || from === to) continue;
    const key = from * places.length + to;
    const cur = counts.get(key);
    if (cur) cur.count++;
    else counts.set(key, { from, to, count: 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.from - b.from || a.to - b.to);
}
