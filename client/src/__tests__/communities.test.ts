import { describe, expect, it } from 'vitest';
import { commonDirectory, communitiesOf } from '../communities';
import { buildModel, communityHue } from '../graph';
import { hullMembers, hullOpacity } from '../scene/hullPoints';
import { tierWeights } from '../scene/lod';
import { node, smallSnapshot } from './fixtures';

const file = (id: number, path: string, community: number, importance = 0.1) => node(id, 'l1', 1, { path, label: path.split('/').at(-1), community, importance });
const names = (nodes: ReturnType<typeof node>[]) => {
  const m = communitiesOf(buildModel({ ...smallSnapshot(), nodes: [node(1, 'l0', 0), ...nodes], edges: [] }));
  return Object.fromEntries([...m].map(([id, c]) => [id, c.name]));
};

describe('community names', () => {
  it('takes the deepest directory that holds 60% of the files', () => {
    expect(commonDirectory(['src/a/x.rs', 'src/a/y.rs', 'src/a/z.rs', 'src/b/w.rs', 'tests/t.rs'])).toBe('src/a');
    expect(commonDirectory(['src/a/x.rs', 'src/a/y.rs', 'src/b/z.rs', 'src/b/w.rs'])).toBe('src');
    expect(commonDirectory(['src/x.rs', 'lib/y.rs'])).toBe('');
    expect(commonDirectory(['src/ab/x.rs', 'src/abc/y.rs'])).toBe('src');
    expect(commonDirectory([])).toBe('');
  });

  it('falls back to the two most central files', () => {
    expect(names([file(10, 'a/one.rs', 3, 0.2), file(11, 'b/two.rs', 3, 0.9), file(12, 'c/three.rs', 3, 0.5)])).toEqual({ 3: 'two.rs, three.rs' });
  });

  it('tells apart communities that share a directory', () => {
    const got = names([file(10, 'src/one.rs', 3, 0.2), file(11, 'src/two.rs', 3, 0.9), file(12, 'src/three.rs', 4), file(13, 'web/a.ts', 5), file(14, 'web/b.ts', 0)]);
    expect(got).toEqual({ 0: 'unassigned', 3: 'src · two.rs', 4: 'src · three.rs', 5: 'web' });
  });

  it('names a community of symbols after the files they live in, and counts files and symbols', () => {
    const m = buildModel({ ...smallSnapshot(), nodes: [node(1, 'l0', 0), file(10, 'src/a/one.rs', 3), node(100, 'l2', 10, { path: 'src/a/one.rs', community: 8 }), node(101, 'l2', 10, { path: 'src/a/two.rs', community: 8 })], edges: [] });
    expect(communitiesOf(m).get(8)).toEqual({ id: 8, name: 'src/a · one.rs', size: 2 });
    expect(communitiesOf(m).get(3)).toEqual({ id: 3, name: 'src/a · one.rs', size: 1 });
  });

  it('leaves the colour rule the XR client mirrors alone', () => {
    expect([1, 14, 1519].map(communityHue)).toEqual([83, 82, 77]);
  });
});

describe('community hulls', () => {
  const line = Float32Array.from(Array.from({ length: 20 }, (_, i) => [i === 19 ? 5000 : i, 0, 0]).flat());
  const members = Array.from({ length: 20 }, (_, i) => i);

  it('are not drawn round files still folded into their directories', () => {
    expect(hullMembers(members, line, new Float32Array(20))).toEqual([]);
  });

  it('leave out the farthest tenth', () => {
    const got = hullMembers(members, line, new Float32Array(20).fill(1));
    expect(got.length).toBe(18);
    expect(got).not.toContain(19);
  });

  it('fade out at both ends of the zoom', () => {
    expect([0, 1, 2].map((z) => hullOpacity(tierWeights(z)))).toEqual([0, 1, 0]);
    expect(hullOpacity(tierWeights(0.5))).toBeCloseTo(0.5);
  });
});
