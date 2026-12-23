/** Which points a community hull is drawn around (pure; `Hulls.tsx` builds the mesh). */

/** Share of members, farthest from the middle first, left outside the hull. */
export const HULL_TRIM = 0.1;
/** A file still folded into its directory is not a point of its own yet. */
export const HULL_MIN_WEIGHT = 0.02;

/**
 * Indices of `members` to wrap: open files only, without the farthest tenth, so
 * one stray file does not stretch the shape across the scene. `positions` are the
 * files' own positions, never the displayed ones, which start at the directory.
 */
export function hullMembers(members: readonly number[], positions: Float32Array, weight: Float32Array): number[] {
  const open = members.filter((i) => weight[i] > HULL_MIN_WEIGHT);
  if (open.length < 4) return [];
  // The median is not dragged towards the strays the way a mean would be.
  const mid = [0, 1, 2].map((a) => {
    const v = open.map((i) => positions[i * 3 + a]).sort((x, y) => x - y);
    return v[v.length >> 1];
  });
  const d2 = (i: number) => (positions[i * 3] - mid[0]) ** 2 + (positions[i * 3 + 1] - mid[1]) ** 2 + (positions[i * 3 + 2] - mid[2]) ** 2;
  const near = open.map((i) => [i, d2(i)] as const).sort((a, b) => a[1] - b[1]);
  return near.slice(0, Math.max(4, Math.ceil(near.length * (1 - HULL_TRIM)))).map(([i]) => i);
}

/** Hull strength for the tier weights: none at L0, where directories are the unit, and gone again at L2. */
export function hullOpacity([, files, symbols]: readonly [number, number, number]): number {
  return files * (1 - symbols);
}
