/**
 * What a community is, in words: Leiden ids say nothing to a reader, so each
 * one is named after the directory most of its files share or, when they are
 * spread out, after its most central files. The number stays the handle for
 * commands ("isolate community 72").
 */
import type { GraphModel } from './graph';

/** Share of a community's files a directory must hold to name it. */
export const PREFIX_SHARE = 0.6;

export interface Community {
  id: number;
  name: string;
  /** Files and symbols in it (what the legend counts). */
  size: number;
}

const base = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The deepest directory holding at least `PREFIX_SHARE` of `paths`, or '' when only the root does. */
export function commonDirectory(paths: readonly string[]): string {
  const need = Math.ceil(paths.length * PREFIX_SHARE);
  let prefix = '';
  let inside = paths;
  for (;;) {
    const counts = new Map<string, string[]>();
    for (const p of inside) {
      const cut = p.indexOf('/', prefix.length);
      if (cut < 0) continue; // the file itself sits here
      const dir = p.slice(0, cut + 1);
      const l = counts.get(dir);
      if (l) l.push(p);
      else counts.set(dir, [p]);
    }
    // At most one child can hold 60%.
    const next = [...counts].find(([, l]) => l.length >= need);
    if (!next) return prefix.replace(/\/$/, '');
    [prefix, inside] = next;
  }
}

function nameAll(model: GraphModel): Map<number, Community> {
  const nodes = model.snapshot.nodes;
  const size = new Map<number, number>();
  const files = new Map<number, Map<string, number>>();
  for (let i = 0; i < model.n; i++) {
    if (model.tier[i] === 0) continue;
    const c = model.community[i];
    size.set(c, (size.get(c) ?? 0) + 1);
    const path = nodes[i].path;
    if (!path) continue;
    let l = files.get(c);
    if (!l) files.set(c, (l = new Map()));
    // A symbol stands for its file only when the file itself is in another community.
    const rank = model.tier[i] === 1 ? 1 + model.importance[i] : 0;
    l.set(path, Math.max(l.get(path) ?? 0, rank));
  }
  const out = new Map<number, Community>();
  const taken = new Map<string, number[]>();
  const central = new Map<number, string[]>();
  for (const [id, n] of size) {
    const all = [...(files.get(id) ?? [])];
    const own = all.filter(([, r]) => r >= 1);
    const members = own.length ? own : all;
    const ranked = [...members].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([p]) => base(p));
    central.set(id, ranked);
    // The server's id for nodes no community claimed.
    const name = id === 0 ? 'unassigned' : commonDirectory(members.map(([p]) => p)) || ranked.slice(0, 2).join(', ') || `community ${id}`;
    out.set(id, { id, name, size: n });
    taken.set(name, [...(taken.get(name) ?? []), id]);
  }
  // Several communities often share a directory: add each one's most central file.
  for (const [name, ids] of taken) {
    if (ids.length < 2) continue;
    for (const id of ids) {
      const lead = central.get(id)?.[0];
      if (lead && !name.includes(lead)) out.get(id)!.name = `${name} · ${lead}`;
    }
  }
  return out;
}

const cache = new WeakMap<GraphModel, Map<number, Community>>();

/** Every community of the model by id (computed once per model). */
export function communitiesOf(model: GraphModel): Map<number, Community> {
  let m = cache.get(model);
  if (!m) cache.set(model, (m = nameAll(model)));
  return m;
}
