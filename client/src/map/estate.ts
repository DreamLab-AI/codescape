/** The map of the current state, and what the server says about whose files they are. */
import type { GraphModel } from '../graph';
import type { Estate, Origin } from '../net/api';
import type { CsState } from '../store';
import { ancestry, buildEstateMap, placeLinks, type EstateMap } from './estateMap';

/** Origin per node index, `undefined` for the repository's own work. Symbols follow their file. */
export function originsOf(model: GraphModel, estate: Estate | null): Map<number, Origin> {
  const out = new Map<number, Origin>();
  if (!estate) return out;
  for (const [id, origin] of Object.entries(estate.origins)) {
    const i = model.index.get(Number(id));
    if (i !== undefined) out.set(i, origin);
  }
  if (!out.size) return out;
  for (let i = 0; i < model.n; i++) {
    if (model.tier[i] !== 2) continue;
    const o = out.get(model.parent[i]);
    if (o) out.set(i, o);
  }
  return out;
}

interface Kept {
  model: GraphModel;
  estate: Estate | null;
  origins: Map<number, Origin>;
  map: EstateMap;
}
let kept: Kept | null = null;

/** Nothing the map is made of differs between two models of the same nodes. */
function sameFiles(a: GraphModel, b: GraphModel): boolean {
  if (a.index !== b.index) return false;
  for (let i = 0; i < a.n; i++) {
    if (a.tier[i] !== 1) continue;
    const x = a.snapshot.nodes[i];
    const y = b.snapshot.nodes[i];
    if (x !== y && (x.size !== y.size || x.path !== y.path || x.lang !== y.lang)) return false;
  }
  return true;
}

function current(s: Pick<CsState, 'model' | 'estate'>): Kept | null {
  if (!s.model) return null;
  if (kept && kept.estate === s.estate) {
    if (kept.model === s.model) return kept;
    if (sameFiles(kept.model, s.model)) return (kept = { ...kept, model: s.model });
  }
  const origins = originsOf(s.model, s.estate);
  kept = { model: s.model, estate: s.estate, origins, map: buildEstateMap(s.model, new Set(origins.keys())) };
  return kept;
}

/** The map for this state; the same object while nothing it shows has changed. */
export function mapOf(s: Pick<CsState, 'model' | 'estate'>): EstateMap | null {
  return current(s)?.map ?? null;
}

/** Origins for this state, by node index. */
export function currentOrigins(s: Pick<CsState, 'model' | 'estate'>): Map<number, Origin> {
  return current(s)?.origins ?? new Map();
}

/** The folder in view: the one selected, or a selected directory node's own. -1 for none. */
export function placeIndex(s: Pick<CsState, 'model' | 'estate' | 'place' | 'selection'>, map: EstateMap): number {
  if (s.place !== null) return map.byPath.get(s.place) ?? -1;
  if (s.selection === null || !s.model) return -1;
  const i = s.model.index.get(s.selection);
  return i !== undefined && s.model.tier[i] === 0 ? map.placeOf[i] : -1;
}

export interface MapLink {
  from: number;
  to: number;
  /** What is counted: packages from a manifest, or files that import. */
  kind: 'package' | 'import';
  count: number;
  /** `a uses b` lines, for packages. */
  detail: string[];
}

/**
 * The links to draw round `at` (-1: everything). Between top-level directories
 * the manifests speak first; imports fill in where they are silent.
 */
export function mapLinks(map: EstateMap, model: GraphModel, estate: Estate | null, at: number): MapLink[] {
  const top = at < 0 || map.places[at].depth === 0;
  const out: MapLink[] = [];
  const seen = new Set<string>();
  if (top && estate) {
    for (const l of estate.links) {
      const from = map.byPath.get(l.from);
      const to = map.byPath.get(l.to);
      if (from === undefined || to === undefined || (at >= 0 && from !== at && to !== at)) continue;
      seen.add(`${from}>${to}`);
      out.push({ from, to, kind: 'package', count: l.uses.length, detail: l.uses.map((u) => `${u.by} uses ${u.package}`) });
    }
  }
  // Repositories are linked by their manifests alone; one repository's folders by imports.
  const skipTop = top && !!estate?.repositories.length;
  for (const l of placeLinks(map, model, at)) {
    if (seen.has(`${l.from}>${l.to}`) || (skipTop && map.places[l.from].depth === 0 && map.places[l.to].depth === 0)) continue;
    out.push({ ...l, kind: 'import', detail: [] });
  }
  return out;
}

/** `visionclaw / client / src`: each step a folder to go to. */
export function crumbs(map: EstateMap, k: number): { name: string; path: string }[] {
  return ancestry(map, k).map((i) => ({ name: map.places[i].name, path: map.places[i].path }));
}
