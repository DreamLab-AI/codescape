/** An edit costs what it changes, and always leaves the model a full rebuild would give. */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { applyDelta, buildModel, updateModel, type GraphModel } from '../graph';
import { FramePipeline } from '../net/FramePipeline';
import { relationName, type CodeEdge, type CodeNode, type GraphDelta, type GraphSnapshot } from '../protocol';
import { FrameState } from '../scene/frameState';
import { initialState, reduce } from '../store';
import { edge, node, smallSnapshot } from './fixtures';

const delta = (p: Partial<GraphDelta>): GraphDelta => ({
  from_revision: 1, to_revision: 2, generated_at_ms: 5, changed_paths: [],
  added_nodes: [], changed_nodes: [], removed_nodes: [], added_edges: [], removed_edges: [], ...p,
});

/** The rule written out plainly: every edge keyed, both lists rebuilt. */
function plainly(s: GraphSnapshot, d: GraphDelta): GraphSnapshot {
  const key = (e: CodeEdge) => `${e.source}>${e.target}>${relationName(e.relation)}`;
  const gone = new Set(d.removed_nodes);
  const nodes = s.nodes.filter((n) => !gone.has(n.id)).map((n) => d.changed_nodes.find((c) => c.id === n.id) ?? n);
  for (const n of d.added_nodes) if (!nodes.some((o) => o.id === n.id)) nodes.push(n);
  const drop = new Set(d.removed_edges.map(key));
  const edges = s.edges.filter((e) => !drop.has(key(e)) && !gone.has(e.source) && !gone.has(e.target));
  for (const e of d.added_edges) {
    if (!edges.some((o) => key(o) === key(e)) && [e.source, e.target].every((id) => nodes.some((n) => n.id === id))) edges.push(e);
  }
  return { ...s, revision: d.to_revision, generated_at_ms: d.generated_at_ms, nodes, edges };
}

describe('live edits', () => {
  it('match a full rebuild over random edits, one after another', () => {
    let seed = 11;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T,>(l: readonly T[]): T => l[rnd(l.length)];
    const some = <T,>(max: number, f: () => T): T[] => Array.from({ length: rnd(max + 1) }, f);
    let shared = 0;
    for (let run = 0; run < 25; run++) {
      let model = buildModel(smallSnapshot());
      let nextId = 1000;
      for (let step = 0; step < 12; step++) {
        const { nodes, edges } = model.snapshot;
        const structural = rnd(2) === 0;
        const variant = (n: CodeNode): CodeNode => ({
          ...n, community: rnd(9), importance: rnd(100) / 100, label: pick(['Alpha', 'test_x', n.label]),
          ...(rnd(4) === 0 ? { path: pick(['src/a.rs', 'tests/b.rs', 'lib/c.rs']) } : {}),
          ...(rnd(6) === 0 && n.tier === 'l2' ? { parent: pick(nodes.filter((x) => x.tier === 'l1').concat(n)).id } : {}),
        });
        const added = structural ? some(2, () => node(nextId++, 'l2', pick(nodes).id)) : [];
        const ids = [...nodes, ...added].map((n) => n.id);
        const d = delta({
          changed_nodes: some(3, () => variant(pick(nodes))).filter((n, i, l) => l.findIndex((o) => o.id === n.id) === i),
          added_nodes: added,
          removed_nodes: structural && nodes.length > 4 ? some(1, () => pick(nodes.filter((n) => n.tier === 'l2').concat(nodes[1])).id) : [],
          added_edges: structural ? some(3, () => edge(pick(ids), pick(ids), pick(['calls', 'imports', 'contains'] as const))) : [],
          removed_edges: structural && edges.length ? some(2, () => pick(edges)) : [],
        });
        const expected = plainly(model.snapshot, d);
        expect(applyDelta(model.snapshot, d)).toEqual(expected);
        const next: GraphModel = updateModel(model, d);
        expect(next).toEqual(buildModel(expected));
        if (next.index === model.index) shared++;
        model = next;
      }
    }
    expect(shared).toBeGreaterThan(50); // the cheap way was really taken
  });

  it('do not change the model they came from', () => {
    const before = buildModel(smallSnapshot());
    updateModel(before, delta({ changed_nodes: [{ ...before.snapshot.nodes[3], community: 77, label: 'New' }] }));
    updateModel(before, delta({ added_nodes: [node(500, 'l2', 10)], added_edges: [edge(500, 10, 'calls')] }));
    expect(before).toEqual(buildModel(smallSnapshot()));
  });

  it('keep the scene buffers when only attributes change, and still repaint', () => {
    const s0 = reduce(initialState({ demo: false, server: 'x' }), { type: 'snapshot', snapshot: smallSnapshot() });
    const pipe = new FramePipeline(() => undefined);
    const frame = new FrameState();
    const cam = new THREE.PerspectiveCamera();
    cam.position.z = 500;
    const draw = (s: typeof s0) => frame.update(s, pipe.buffers, cam, 1000, 0.016, new THREE.Vector3());
    pipe.setModel(s0.model!);
    for (let i = 0; i < 400; i++) draw(s0);
    const { buffers } = pipe;
    const { smooth, version } = frame;
    const event = { type: 'delta', ...delta({ changed_nodes: [{ ...s0.model!.snapshot.nodes[3], size: 99 }] }) } as const;
    const s1 = reduce(s0, { type: 'server', event, nowMs: 1 });
    pipe.setModel(s1.model!);
    draw(s1);
    expect(pipe.buffers).toBe(buffers);
    expect(frame.smooth).toBe(smooth);
    expect(frame.model).toBe(s1.model);
    expect(frame.version).toBeGreaterThan(version);

    const grown = reduce(s1, { type: 'server', event: { type: 'delta', ...delta({ from_revision: 2, to_revision: 3, added_nodes: [node(500, 'l2', 10)] }) }, nowMs: 2 });
    pipe.setModel(grown.model!);
    draw(grown);
    expect(frame.n).toBe(7);
    expect(frame.smooth).not.toBe(smooth);
  });
});
