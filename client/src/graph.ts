/**
 * Client-side graph model: dense, index-addressed views of a GraphSnapshot so
 * the render loop never touches the JSON objects or allocates per node.
 */
import {
  relationName,
  tierIndex,
  type CodeEdge,
  type CodeNode,
  type GraphDelta,
  type GraphSnapshot,
  type Lang,
} from './protocol';

export interface GraphModel {
  snapshot: GraphSnapshot;
  n: number;
  /** Wire id per index. */
  ids: Uint32Array;
  /** Wire id → index. */
  index: Map<number, number>;
  tier: Uint8Array;
  /** Parent index per node, -1 when none or unknown. */
  parent: Int32Array;
  /** Snapshot-time community per index (the live value comes from frames). */
  community: Uint32Array;
  importance: Float32Array;
  /** 1 when the node looks like test code. */
  isTest: Uint8Array;
  /** Index into `roots` of the node's top-level directory (its repository in an estate scene), -1 if unknown. */
  root: Int32Array;
  /** Index of the L0 aggregate each node rolls up to (itself for L0), -1 when none. */
  region: Int32Array;
  /** Undirected CSR adjacency over every non-structural relation plus structural links. */
  adjStart: Uint32Array;
  adjList: Uint32Array;
  /** Directed call edges as index pairs. */
  calls: Uint32Array;
  /** File-level import edges as index pairs (symbol imports lifted to their files, deduplicated). */
  fileImports: Uint32Array;
  /** Lower-cased labels for search. */
  labelsLower: string[];
  langs: Lang[];
  /** Top-level directory names present, sorted; each is an L0 node. */
  roots: string[];
}

const TEST_RE = /(^|\/)(tests?|__tests__|spec|specs|testdata|fixtures)\/|[._-](test|spec)\.[a-z]+$|_test\.go$|^test_.*\.py$|\/test_[^/]*\.py$/i;

export function looksLikeTest(n: Pick<CodeNode, 'path' | 'label'>): boolean {
  if (n.path && TEST_RE.test(n.path)) return true;
  return /^test_|^tests?$|_tests?$/i.test(n.label);
}

/** Top-level directory of a node: an L0 node is its own; others take their path's first component. */
export function topDir(n: Pick<CodeNode, 'tier' | 'path' | 'label'>): string {
  const p = n.path ?? (n.tier === 'l0' ? n.label : null);
  if (p === null) return '';
  const i = p.indexOf('/');
  return i > 0 ? p.slice(0, i) : p;
}

/** `prev`: an earlier model of the same repository, to reuse what unchanged nodes already worked out. */
export function buildModel(snapshot: GraphSnapshot, prev?: GraphModel): GraphModel {
  const nodes = snapshot.nodes;
  const n = nodes.length;
  const ids = new Uint32Array(n);
  const index = new Map<number, number>();
  const tier = new Uint8Array(n);
  const community = new Uint32Array(n);
  const importance = new Float32Array(n);
  const isTest = new Uint8Array(n);
  const root = new Int32Array(n).fill(-1);
  const rootIndex = new Map<string, number>();
  const rootOf = (name: string): number => {
    let r = rootIndex.get(name);
    if (r === undefined) {
      r = rootIndex.size;
      rootIndex.set(name, r);
    }
    return r;
  };
  const labelsLower: string[] = new Array(n);
  const langSet = new Set<Lang>();
  for (let i = 0; i < n; i++) {
    const nd = nodes[i];
    ids[i] = nd.id;
    index.set(nd.id, i);
    tier[i] = tierIndex(nd.tier);
    community[i] = nd.community;
    importance[i] = nd.importance;
    const was = prev?.index.get(nd.id);
    const known = was !== undefined && prev!.snapshot.nodes[was] === nd;
    isTest[i] = known ? prev!.isTest[was] : looksLikeTest(nd) ? 1 : 0;
    const td = topDir(nd);
    if (td !== '') root[i] = rootOf(td);
    labelsLower[i] = known ? prev!.labelsLower[was] : nd.label.toLowerCase();
    if (nd.tier !== 'l0') langSet.add(nd.lang);
  }
  // Sort roots by name and remap the per-node indices to the sorted order.
  const roots = [...rootIndex.keys()].sort();
  const remap = new Int32Array(rootIndex.size);
  roots.forEach((name, k) => (remap[rootIndex.get(name)!] = k));
  for (let i = 0; i < n; i++) if (root[i] >= 0) root[i] = remap[root[i]];
  const parent = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const p = nodes[i].parent;
    if (p !== 0) parent[i] = index.get(p) ?? -1;
    if (root[i] < 0 && parent[i] >= 0) root[i] = root[parent[i]];
  }
  const region = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let j = i;
    for (let guard = 0; guard < 8 && j >= 0; guard++) {
      if (tier[j] === 0) {
        region[i] = j;
        break;
      }
      j = parent[j];
    }
  }

  // Adjacency (undirected) for k-hop focus, plus call and lifted file-import pairs.
  const degree = new Uint32Array(n);
  const calls: number[] = [];
  const importKeys = new Set<number>();
  const fileImports: number[] = [];
  const fileOf = (i: number): number => {
    let j = i;
    for (let g = 0; g < 8 && j >= 0; g++) {
      if (tier[j] === 1) return j;
      j = parent[j];
    }
    return -1;
  };
  const resolved = new Uint32Array(snapshot.edges.length * 2);
  let links = 0;
  for (const e of snapshot.edges) {
    const s = index.get(e.source);
    const t = index.get(e.target);
    if (s === undefined || t === undefined || s === t) continue;
    resolved[links++] = s;
    resolved[links++] = t;
    degree[s]++;
    degree[t]++;
    const rel = relationName(e.relation);
    if (rel === 'calls') {
      calls.push(s, t);
    } else if (rel === 'imports' || rel === 'imports_from') {
      const fs = fileOf(s);
      const ft = fileOf(t);
      if (fs >= 0 && ft >= 0 && fs !== ft) {
        const key = fs * 0x100000 + ft; // n < 2^20 per side keeps this exact below 2^53
        if (!importKeys.has(key)) {
          importKeys.add(key);
          fileImports.push(fs, ft);
        }
      }
    }
  }
  const adjStart = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) adjStart[i + 1] = adjStart[i] + degree[i];
  const fill = adjStart.slice(0, n);
  const adjList = new Uint32Array(adjStart[n]);
  for (let k = 0; k < links; k += 2) {
    const s = resolved[k];
    const t = resolved[k + 1];
    adjList[fill[s]++] = t;
    adjList[fill[t]++] = s;
  }

  return {
    snapshot,
    n,
    ids,
    index,
    tier,
    parent,
    community,
    importance,
    isTest,
    root,
    region,
    adjStart,
    adjList,
    calls: Uint32Array.from(calls),
    fileImports: Uint32Array.from(fileImports),
    labelsLower,
    langs: [...langSet].sort(),
    roots,
  };
}

/** Breadth-first k-hop neighbourhood of `seeds` (indices), capped at `cap` nodes. Returns index → hop. */
export function kHop(model: GraphModel, seeds: readonly number[], k: number, cap = 50_000): Map<number, number> {
  const hop = new Map<number, number>();
  let frontier: number[] = [];
  for (const s of seeds) {
    if (s >= 0 && s < model.n && !hop.has(s)) {
      hop.set(s, 0);
      frontier.push(s);
    }
  }
  for (let d = 1; d <= k && frontier.length && hop.size < cap; d++) {
    const next: number[] = [];
    for (const u of frontier) {
      for (let a = model.adjStart[u]; a < model.adjStart[u + 1]; a++) {
        const v = model.adjList[a];
        if (!hop.has(v)) {
          hop.set(v, d);
          next.push(v);
          if (hop.size >= cap) return hop;
        }
      }
    }
    frontier = next;
  }
  return hop;
}

const edgeKey = (e: CodeEdge) => `${e.source}>${e.target}>${relationName(e.relation)}`;

/**
 * Apply a server delta to a snapshot (pure; mirrors `GraphDelta::apply`).
 * A list the delta leaves alone is returned as the same array: `updateModel` relies on it.
 */
export function applyDelta(s: GraphSnapshot, d: GraphDelta): GraphSnapshot {
  const removed = new Set(d.removed_nodes);
  let nodes = s.nodes;
  if (removed.size || d.changed_nodes.length) {
    const changed = new Map(d.changed_nodes.map((nd) => [nd.id, nd] as const));
    nodes = [];
    for (const nd of s.nodes) if (!removed.has(nd.id)) nodes.push(changed.get(nd.id) ?? nd);
  }
  let edges = s.edges;
  if (d.added_nodes.length || d.added_edges.length) {
    const seen = new Set<number>();
    for (const nd of nodes) seen.add(nd.id);
    if (d.added_nodes.length && nodes === s.nodes) nodes = nodes.slice();
    for (const nd of d.added_nodes) {
      if (!seen.has(nd.id)) {
        nodes.push(nd);
        seen.add(nd.id);
      }
    }
    edges = editEdges(s.edges, d, removed, (e) => seen.has(e.source) && seen.has(e.target));
  } else if (removed.size || d.removed_edges.length) {
    edges = editEdges(s.edges, d, removed, () => false);
  }
  return { ...s, revision: d.to_revision, generated_at_ms: d.generated_at_ms, nodes, edges };
}

/** Only edges leaving a node named by the delta's edges can match one, so only those get a key. */
function editEdges(from: readonly CodeEdge[], d: GraphDelta, removed: ReadonlySet<number>, joins: (e: CodeEdge) => boolean): CodeEdge[] {
  const sources = new Set([...d.removed_edges, ...d.added_edges].map((e) => e.source));
  const drop = new Set(d.removed_edges.map(edgeKey));
  const have = new Set<string>();
  const edges: CodeEdge[] = [];
  for (const e of from) {
    if (removed.has(e.source) || removed.has(e.target)) continue;
    if (sources.has(e.source)) {
      const k = edgeKey(e);
      if (drop.has(k)) continue;
      have.add(k);
    }
    edges.push(e);
  }
  for (const e of d.added_edges) {
    const k = edgeKey(e);
    if (!have.has(k) && joins(e)) {
      edges.push(e);
      have.add(k);
    }
  }
  return edges;
}

/**
 * The model after a delta, equal to `buildModel(applyDelta(prev.snapshot, d))`.
 *
 * When only node attributes changed, every index and link array is shared with `prev`.
 * The same `index` object therefore means the same index space, and the scene keeps its
 * buffers (FramePipeline.setModel, FrameState.update, Nodes).
 */
export function updateModel(prev: GraphModel, d: GraphDelta): GraphModel {
  const snapshot = applyDelta(prev.snapshot, d);
  const sameNodes = d.removed_nodes.length === 0 && snapshot.nodes.length === prev.n;
  if (!sameNodes || snapshot.edges !== prev.snapshot.edges) return buildModel(snapshot, prev);
  const moved: number[] = [];
  for (const nd of d.changed_nodes) {
    const i = prev.index.get(nd.id);
    if (i === undefined) continue;
    const now = snapshot.nodes[i];
    const was = prev.snapshot.nodes[i];
    if (now.tier !== was.tier || now.parent !== was.parent || now.lang !== was.lang || topDir(now) !== topDir(was)) return buildModel(snapshot, prev);
    moved.push(i);
  }
  if (moved.length === 0) return { ...prev, snapshot };
  const next: GraphModel = {
    ...prev,
    snapshot,
    community: prev.community.slice(),
    importance: prev.importance.slice(),
    isTest: prev.isTest.slice(),
    labelsLower: prev.labelsLower.slice(),
  };
  for (const i of moved) {
    const nd = snapshot.nodes[i];
    next.community[i] = nd.community;
    next.importance[i] = nd.importance;
    next.isTest[i] = looksLikeTest(nd) ? 1 : 0;
    next.labelsLower[i] = nd.label.toLowerCase();
  }
  return next;
}

/** Community hue in degrees: the estate's `(id * 83) % 360`. */
export function communityHue(c: number): number {
  return (c * 83) % 360;
}

/** HSL (h in degrees, s/l in 0..1) to linear-ish sRGB triple 0..1. */
export function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)];
}

export function communityRgb(c: number): [number, number, number] {
  return hslToRgb(communityHue(c), 0.68, 0.56);
}

export function communityCss(c: number): string {
  return `hsl(${communityHue(c)} 68% 56%)`;
}
