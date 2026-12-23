import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyDelta } from '../graph';
import type { GraphDelta, GraphSnapshot, ServerEvent } from '../protocol';
import { node, smallSnapshot } from './fixtures';
import { hello, live, type Live } from './live';

let l: Live;
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  l.session.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const delta = (from: number, over: Partial<GraphDelta> = {}): GraphDelta => ({
  from_revision: from,
  to_revision: from + 1,
  generated_at_ms: from,
  changed_paths: [],
  added_nodes: [node(200 + from, 'l2', 10)],
  changed_nodes: [],
  removed_nodes: [],
  added_edges: [],
  removed_edges: [],
  ...over,
});
const event = (d: GraphDelta): ServerEvent => ({ type: 'delta', ...d });
/** The server's own graph after each delta in turn. */
const serverAt = (deltas: GraphDelta[]): GraphSnapshot => deltas.reduce(applyDelta, smallSnapshot());
const held = () => l.session.store.getState().model!.snapshot;

async function connected(): Promise<void> {
  l = live();
  l.events().open();
  l.events().message(hello());
  await l.landSnapshot(smallSnapshot());
  expect(l.snapshotRequests()).toBe(1);
}

describe('graph revisions', () => {
  it('a skipped revision reloads the snapshot exactly once and ends equal to the server', async () => {
    await connected();
    const all = [delta(1), delta(2, { removed_nodes: [110] }), delta(3), delta(4), delta(5)];
    l.events().message(event(all[0]));
    expect(held().revision).toBe(2);
    // all[1] is lost; the ones after it arrive before the reload lands.
    l.events().message(event(all[2]));
    l.events().message(event(all[3]));
    expect(held().revision).toBe(2);
    expect(l.snapshotRequests()).toBe(2);
    await l.landSnapshot(serverAt(all.slice(0, 3)));
    l.events().message(event(all[4]));
    expect(held()).toEqual(serverAt(all));
    expect(held().nodes.some((n) => n.id === 110)).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(l.snapshotRequests()).toBe(2);
  });

  it('a duplicate or older delta changes nothing', async () => {
    await connected();
    l.events().message(event(delta(1)));
    const before = l.session.store.getState().model;
    l.events().message(event(delta(1)));
    l.events().message(event(delta(0)));
    expect(l.session.store.getState().model).toBe(before);
    expect(l.snapshotRequests()).toBe(1);
  });

  it('deltas ahead of the first snapshot are kept, and those it includes are not applied twice', async () => {
    l = live();
    l.events().open();
    l.events().message(hello());
    const all = [delta(1), delta(2)];
    all.forEach((d) => l.events().message(event(d)));
    await l.landSnapshot(serverAt(all.slice(0, 1)));
    expect(held()).toEqual(serverAt(all));
    expect(l.snapshotRequests()).toBe(1);
  });

  it('a reconnect compares revisions through hello', async () => {
    await connected();
    l.events().message(hello());
    expect(l.snapshotRequests()).toBe(1);
    l.events().message(hello({ revision: 4 }));
    expect(l.snapshotRequests()).toBe(2);
    await l.landSnapshot(serverAt([delta(1), delta(2), delta(3)]));
    expect(held().revision).toBe(4);
    expect(l.snapshotRequests()).toBe(2);
  });

  it('a restarted server replaces the graph although its revision is lower', async () => {
    await connected();
    l.events().message(event(delta(1)));
    l.events().message(hello({ revision: 1 }));
    await l.landSnapshot(smallSnapshot());
    expect(held()).toEqual(smallSnapshot());
    expect(l.snapshotRequests()).toBe(2);
  });

  /** The server went away and the socket's next attempt reaches its successor. */
  async function reconnect(): Promise<void> {
    l.events().drop();
    await vi.advanceTimersByTimeAsync(60_000);
    l.events().open();
  }

  it('a restarted server at the very revision held still replaces the graph', async () => {
    await connected();
    const changed = { ...smallSnapshot(), nodes: smallSnapshot().nodes.filter((n) => n.id !== 110) };
    await reconnect();
    l.events().message(hello({ nodes: 5 }));
    expect(l.snapshotRequests()).toBe(2);
    l.events().message(event(delta(1))); // made for the new graph: waits for it
    await l.landSnapshot(changed);
    expect(held()).toEqual(applyDelta(changed, delta(1)));
    l.events().message(hello({ revision: 2 })); // the same connection again: nothing to do
    expect(l.snapshotRequests()).toBe(2);
  });

  it('a delta from before a restart is not applied to the new graph', async () => {
    l = live();
    l.events().open();
    l.events().message(hello());
    l.events().message(event(delta(1))); // waits for the first snapshot
    await reconnect();
    l.events().message(hello());
    await l.landSnapshot(smallSnapshot()); // asked for before the restart
    await l.landSnapshot(smallSnapshot());
    expect(held()).toEqual(smallSnapshot());
    expect(l.snapshotRequests()).toBe(2);
  });

  it('a graph loaded before the feed first opened is checked too', async () => {
    l = live();
    await l.landSnapshot(smallSnapshot());
    await reconnect();
    l.events().message(hello());
    expect(l.snapshotRequests()).toBe(2);
  });

  it('a snapshot in flight across a restart is not adopted', async () => {
    await connected();
    l.events().message(event(delta(3))); // gap: reload under way
    l.events().message(hello({ epoch: 2, revision: 1 }));
    await l.landSnapshot({ ...smallSnapshot(), revision: 4 });
    expect(held()).toEqual(smallSnapshot());
    await l.landSnapshot({ ...smallSnapshot(), epoch: 2 });
    expect(held().epoch).toBe(2);
    expect(l.snapshotRequests()).toBe(3);
  });

  it('a failed reload is retried and the waiting deltas still apply', async () => {
    await connected();
    vi.stubGlobal('fetch', () => Promise.reject(new Error('down')));
    l.events().message(event(delta(2)));
    await vi.advanceTimersByTimeAsync(0);
    expect(l.session.store.getState().snapshotError).toBe('down');
    const all = [delta(1), delta(2), delta(3)];
    l.events().message(event(all[2]));
    vi.stubGlobal('fetch', () => Promise.resolve({ ok: true, json: () => Promise.resolve(serverAt(all.slice(0, 2))) }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(held()).toEqual(serverAt(all));
  });

  it('an analytics pass that changed nothing keeps the layout settled', async () => {
    await connected();
    l.events().message({ type: 'settled', revision: 1 });
    l.events().message(event(delta(1, { added_nodes: [] })));
    expect(l.session.store.getState().hud.settled).toBe(true);
    l.events().message(event(delta(2)));
    expect(held().revision).toBe(3);
    expect(l.session.store.getState().hud.settled).toBe(false);
  });
});

describe('lag', () => {
  const lag = () => l.session.store.getState().hud.lag;

  it('shows the server report, holds it while repeated, and drops it on zero', async () => {
    await connected();
    l.events().message({ type: 'lag', behind: 7 });
    vi.advanceTimersByTime(500);
    expect(lag()).toBe(7);
    for (let k = 0; k < 6; k++) {
      vi.advanceTimersByTime(1000);
      l.events().message({ type: 'lag', behind: 3 });
    }
    vi.advanceTimersByTime(500);
    expect(lag()).toBe(3);
    l.events().message({ type: 'lag', behind: 0 });
    vi.advanceTimersByTime(500);
    expect(lag()).toBe(0);
  });

  it('expires after 3 s without another report', async () => {
    await connected();
    l.events().message({ type: 'lag', behind: 7 });
    vi.advanceTimersByTime(2500);
    expect(lag()).toBe(7);
    vi.advanceTimersByTime(1000);
    expect(lag()).toBe(0);
  });
});
