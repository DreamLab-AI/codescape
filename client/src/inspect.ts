/** What the inspector lists about a node, from the node route or the loaded graph. */
import type { GraphModel } from './graph';
import { fileLinks } from './map/fileLinks';
import type { Neighbour } from './net/api';
import { relationName } from './protocol';

export interface LinkGroup {
  title: string;
  ids: number[];
}

const GROUPS: { title: string; relations: string[]; direction: Neighbour['direction'] }[] = [
  { title: 'Callers', relations: ['calls'], direction: 'in' },
  { title: 'Callees', relations: ['calls'], direction: 'out' },
  { title: 'Imports', relations: ['imports', 'imports_from'], direction: 'out' },
];

/** Non-empty groups of distinct nodes this page knows, most important first; the container leads. */
export function linkGroups(model: GraphModel, id: number, neighbours: readonly Neighbour[]): LinkGroup[] {
  const out: LinkGroup[] = [];
  const i = model.index.get(id);
  const parent = i === undefined ? -1 : model.parent[i];
  if (parent >= 0) out.push({ title: 'Inside', ids: [model.ids[parent]] });
  const weight = (n: number) => model.importance[model.index.get(n)!];
  for (const g of GROUPS) {
    const ids = new Set(neighbours.filter((n) => n.direction === g.direction && g.relations.includes(n.relation) && model.index.has(n.id)).map((n) => n.id));
    if (ids.size) out.push({ title: g.title, ids: [...ids].sort((a, b) => weight(b) - weight(a) || a - b) });
  }
  return out;
}

/** Path words that a parser took for packages. */
const NOT_PACKAGES = new Set(['super', 'self', 'crate']);

/** For a file: the files it needs, those that need it, and what it takes from outside. */
export function fileGroups(model: GraphModel, i: number): LinkGroup[] {
  const { uses, usedBy } = fileLinks(model, i);
  const outside = new Set<number>();
  for (let a = model.adjStart[i]; a < model.adjStart[i + 1]; a++) {
    const j = model.adjList[a];
    if (model.tier[j] === 2 && model.snapshot.nodes[j].kind === 'external' && !NOT_PACKAGES.has(model.snapshot.nodes[j].label)) outside.add(j);
  }
  const ids = (l: Iterable<number>) => [...l].map((j) => model.ids[j]);
  const byName = [...outside].sort((a, b) => (model.snapshot.nodes[a].label < model.snapshot.nodes[b].label ? -1 : 1));
  return [
    { title: 'Depends on', ids: ids(uses) },
    { title: 'Used by', ids: ids(usedBy) },
    { title: 'From outside', ids: ids(byName) },
  ].filter((g) => g.ids.length);
}

/** The same links read off the loaded graph: the demo has no server, and an answer may be late or fail. */
export function modelNeighbours(model: GraphModel, id: number): Neighbour[] {
  const out: Neighbour[] = [];
  for (const e of model.snapshot.edges) {
    if (e.source === id) out.push({ id: e.target, relation: relationName(e.relation), direction: 'out' });
    if (e.target === id) out.push({ id: e.source, relation: relationName(e.relation), direction: 'in' });
  }
  return out;
}

/** Copy text, also on a plain-http page, where the clipboard API is missing. */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* refused: try the old way */
    }
  }
  const el = document.createElement('textarea');
  el.value = text;
  el.style.position = 'fixed';
  el.style.opacity = '0';
  document.body.appendChild(el);
  el.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    el.remove();
  }
}
