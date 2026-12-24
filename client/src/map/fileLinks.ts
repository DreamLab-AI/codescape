/** The files one link away from a file or symbol, by direction. */
import type { GraphModel } from '../graph';

export interface FileLinks {
  /** Files it imports or calls into, as node indices, most important first. */
  uses: number[];
  /** Files that import it or call into it. */
  usedBy: number[];
}

/** For a file, its imports and its symbols' calls; for a symbol, its own calls. */
export function fileLinks(model: GraphModel, i: number): FileLinks {
  const fileOf = (j: number) => {
    let k = j;
    for (let g = 0; g < 8 && k >= 0 && model.tier[k] === 2; g++) k = model.parent[k];
    return k >= 0 && model.tier[k] === 1 ? k : -1;
  };
  const uses = new Set<number>();
  const usedBy = new Set<number>();
  const me = fileOf(i);
  const mine = (j: number) => (i === me ? fileOf(j) === me : j === i);
  const scan = (pairs: Uint32Array) => {
    for (let k = 0; k < pairs.length; k += 2) {
      const [s, t] = [pairs[k], pairs[k + 1]];
      const out = mine(s);
      if (!out && !mine(t)) continue;
      const other = fileOf(out ? t : s);
      if (other >= 0 && other !== me) (out ? uses : usedBy).add(other);
    }
  };
  scan(model.calls);
  if (i === me) scan(model.fileImports);
  const order = (s: Set<number>) => [...s].sort((a, b) => model.importance[b] - model.importance[a] || a - b);
  return { uses: order(uses), usedBy: order(usedBy) };
}
