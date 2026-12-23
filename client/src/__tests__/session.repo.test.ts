import { afterEach, describe, expect, it, vi } from 'vitest';
import { smallSnapshot } from './fixtures';
import { flush, hello, live, type Live } from './live';

let l: Live;
afterEach(() => {
  l.session.dispose();
  vi.unstubAllGlobals();
});

describe('scene links (?repo=)', () => {
  it('names the repository in every REST and socket URL', async () => {
    l = live('?repo=b%20c', () => ({}));
    await l.landSnapshot({ ...smallSnapshot(), repo: 'b c' });
    await l.session.api.node(7);
    await l.session.api.search('x');
    await l.session.api.query('focus x');
    const urls = [...l.fetched.map((u) => new URL(u, 'http://cs.test:4100')), ...['events', 'positions'].map((k) => new URL(l.sockets(k)[0].url)), new URL(l.session.socketUrl('voice'))];
    expect(urls.map((u) => u.pathname)).toEqual(['/api/graph/snapshot', '/api/health', '/api/graph/node/7', '/api/graph/search', '/api/graph/query', '/ws/events', '/ws/positions', '/ws/voice']);
    for (const u of urls) expect(u.searchParams.get('repo'), u.pathname).toBe('b c');
    expect(urls[3].searchParams.get('q')).toBe('x');
  });

  it('leaves repo out when the page names none', async () => {
    l = live('');
    expect(l.fetched).toEqual(['/api/graph/snapshot?tier=l2']);
    expect(l.events().url).not.toContain('repo=');
  });

  for (const first of ['hello', 'snapshot'] as const) {
    it(`refuses live data for another repository (${first} first)`, async () => {
      l = live('?repo=b');
      l.events().open();
      if (first === 'hello') l.events().message(hello({ repo: 'a' }));
      await l.landSnapshot({ ...smallSnapshot(), repo: 'b' });
      if (first === 'snapshot') l.events().message(hello({ repo: 'a' }));
      await flush();
      const before = l.session.store.getState();
      expect(before.fault).toContain('“b”');
      expect(before.fault).toContain('“a”');
      expect(l.sockets('positions').every((s) => s.readyState === 3)).toBe(true);
      l.events().message({ type: 'delta', from_revision: 1, to_revision: 2, generated_at_ms: 1, changed_paths: [], added_nodes: [], changed_nodes: [], removed_nodes: [100], added_edges: [], removed_edges: [] });
      expect(l.session.store.getState().model).toBe(before.model);
      // The right feed clears it.
      l.events().message(hello({ repo: 'b' }));
      expect(l.session.store.getState().fault).toBeNull();
      expect(l.sockets('positions').at(-1)?.readyState).toBe(0);
    });
  }
});
