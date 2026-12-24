import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeCommand, parseLocalCommand, serverPhrase, viewCommandOf } from '../commands';
import type { QueryResult } from '../protocol';
import type { CsState } from '../store';
import { smallSnapshot } from './fixtures';
import commands from './fixtures/commands.json';
import phrases from './fixtures/phrases.json';
import { flush, hello, live, type Live } from './live';

const NOW = 1_700_000_000_000;
let l: Live;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  l = live();
});
afterEach(() => {
  l.session.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Everything a view command may change. */
const view = (s: CsState) => ({ selection: s.selection, history: s.history, filter: s.filter, timeline: s.timeline, follow: s.follow, camera: s.cameraCue });
const state = () => l.session.store.getState();
const all = commands as unknown as { variant: string; text: string; result: QueryResult }[];
/** The server's answer, with its nodes moved onto the client's test graph. */
const answer = (text: string, over: Partial<QueryResult> = {}) => {
  const c = all.find((x) => x.text === text)!;
  return { type: 'query' as const, ...c.result, node_ids: c.result.node_ids.length ? [110] : [], path: [], candidates: [], ...(text === 'follow claude' ? { actors: [7] } : {}), ...over };
};

/** Selected 101 after 100 after 10, with one other actor about, everything filtered and paused. */
async function ready(): Promise<void> {
  l.events().open();
  l.events().message(hello());
  await l.landSnapshot(smallSnapshot());
  const d = l.session.store.dispatch;
  l.events().message({ type: 'presence', actor: 7, actor_label: 'claude:tab0', actor_kind: 'agent', kind: 'focus', node_ids: [110], paths: [], text: null, ts_ms: NOW - 5000 });
  for (const id of [10, 100, 101]) d({ type: 'select', id });
  d({ type: 'filter', patch: { langs: ['python'], community: 2, hideTests: false } });
  d({ type: 'timeline', patch: { mode: 'paused', t: NOW - 60_000 } });
  d({ type: 'follow', actor: 8 });
}

type View = ReturnType<typeof view>;
const cue = (kind: View['camera']['kind']) => (v: View) => ({ ...v, camera: { kind, n: v.camera.n + 1 } });
/** Each view command's whole effect, once. */
const EFFECT: Record<string, (v: View) => View> = {
  'show only rust': (v) => ({ ...v, filter: { ...v.filter, langs: ['rust'], community: null } }),
  'show only community 1': (v) => ({ ...v, filter: { ...v.filter, langs: [], community: 1 } }),
  'show all': (v) => ({ ...v, filter: { ...v.filter, langs: [], community: null, hideTests: false } }),
  'hide tests': (v) => ({ ...v, filter: { ...v.filter, hideTests: true } }),
  isolate: (v) => ({ ...v, filter: { ...v.filter, community: 1 } }),
  'isolate community 1': (v) => ({ ...v, filter: { ...v.filter, community: 1 } }),
  'zoom in': cue('zoom_in'),
  'zoom out': cue('zoom_out'),
  overview: (v) => ({ ...cue('overview')(v), selection: null, history: [10, 100, 101] }),
  back: (v) => ({ ...cue('focus')(v), selection: 100, history: [10] }),
  'rewind 5 minutes': (v) => ({ ...v, timeline: { ...v.timeline, t: NOW - 60_000 - 300_000 } }),
  replay: (v) => ({ ...v, timeline: { ...v.timeline, mode: 'replay' } }),
  live: (v) => ({ ...v, timeline: { ...v.timeline, mode: 'live', t: null } }),
  'follow claude': (v) => ({ ...cue('focus')(v), follow: 7, selection: 110, history: [10, 100, 101] }),
  'stop following': (v) => ({ ...v, follow: null }),
};

describe('server commands', () => {
  it('has an expected effect for every view command the server can send, and no other', () => {
    const views = all.filter((c) => viewCommandOf(c.result.command)).map((c) => c.text);
    expect(views.sort()).toEqual(Object.keys(EFFECT).sort());
    const graph = [...new Set(all.filter((c) => !viewCommandOf(c.result.command)).map((c) => c.variant))].sort();
    expect(graph).toEqual(['affected', 'ask', 'callees', 'callers', 'explain', 'focus', 'help', 'path', 'what_did', 'what_is_doing']);
  });

  for (const [text, effect] of Object.entries(EFFECT)) {
    it(`“${text}” acts once, typed`, async () => {
      await ready();
      const before = view(state());
      l.session.command(text);
      expect(l.events().json('command')).toEqual([{ type: 'command', text: serverPhrase(parseLocalCommand(text)!) }]);
      expect(view(state())).toEqual(before); // the server's answer is what acts
      l.events().message(answer(text));
      expect(view(state())).toEqual(effect(before));
      expect(state().asked).toBe(text);
    });

    it(`“${text}” acts once, spoken`, async () => {
      await ready();
      const before = view(state());
      l.session.onVoiceEvent({ type: 'caption', actor: 1, text: `please ${text}`, partial: false, ts_ms: NOW });
      l.session.onVoiceEvent(answer(text));
      expect(view(state())).toEqual(effect(before));
      expect(state().asked).toBe(`please ${text}`);
    });
  }

  it('follows whom the server means, and nobody when a name fits several', async () => {
    await ready();
    l.events().message({ type: 'presence', actor: 9, actor_label: 'my claude', actor_kind: 'human', kind: 'focus', node_ids: [100], paths: [], text: null, ts_ms: NOW });
    l.events().message(answer('follow claude', { actors: [7, 9], answer: 'claude may be any of 2' }));
    expect([state().follow, state().query?.answer]).toEqual([8, 'claude may be any of 2']);
    l.events().message(answer('follow claude', { actors: undefined }));
    expect(state().follow).toBe(8);
    l.events().message(answer('follow claude', { actors: [9] }));
    expect(state().follow).toBe(9);
    // Out of the server's reach the page looks for itself: agents first.
    l.events().drop();
    l.session.command('follow claude');
    expect(state().follow).toBe(7);
    l.events().message({ type: 'presence', actor: 11, actor_label: 'claude:tab1', actor_kind: 'agent', kind: 'focus', node_ids: [100], paths: [], text: null, ts_ms: NOW });
    l.session.command('stop following');
    l.session.command('follow claude');
    expect(state().follow).toBeNull();
    expect(state().errors.at(-1)?.message).toContain('may be any of: agent “');
  });

  it('says where “back” went, and that it went nowhere', async () => {
    await ready();
    l.events().message(answer('back'));
    expect(state().query?.answer).toBe('Back to n100.');
    l.events().message(answer('back'));
    l.events().message(answer('back', { node_ids: [] }));
    expect(state().query?.answer).toBe('Nothing to go back to.');
    expect(state().selection).toBe(10);
  });

  it('takes the server’s previous node when this page has no history', async () => {
    l.events().open();
    await l.landSnapshot(smallSnapshot());
    l.events().message(answer('back'));
    expect(state().selection).toBe(110);
  });

  it('keeps page-only commands off the wire', async () => {
    await ready();
    l.session.command('pause');
    l.session.command('help');
    l.session.command('clear');
    expect(l.events().json('command')).toEqual([]);
    expect(state()).toMatchObject({ selection: null, query: null });
  });

  it('acts locally, once, while the events socket is down', async () => {
    await ready();
    l.events().drop();
    const before = view(state());
    l.session.command('rewind 5 minutes');
    expect(view(state())).toEqual(EFFECT['rewind 5 minutes'](before));
  });

  it('sends an unparsed phrase over REST while the socket is down, and applies the answer', async () => {
    await ready();
    l.events().drop();
    vi.stubGlobal('fetch', () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ...answer('zoom in') }) }));
    const n = state().cameraCue.n;
    l.session.command('closer');
    await flush();
    expect(state().cameraCue).toEqual({ kind: 'zoom_in', n: n + 1 });
    expect(state().asked).toBe('closer');
  });

  const TYPED = [
    'overview', 'zoom out all the way', 'show everything', 'reset view', 'home', 'zoom in', 'zoom out', 'back', 'previous', 'show all', 'clear filter',
    'hide test', 'replay', 'live', 'resume', 'unfollow', 'isolate', 'isolate 3', 'isolate community three', 'rewind 30', 'rewind 30s', 'rewind thirty seconds',
    'go back 2 min', 'follow claude', 'show only community 4', 'show only rust code', 'show only ts', 'show only js', 'show only py', 'show only golang',
    'show only godot', 'show only c++', 'show only cuda', 'show only bash', 'show only nix', 'show only docs',
  ];
  it.each(TYPED)('the server reads “%s” as this page does', async (text) => {
    const local = parseLocalCommand(text)!;
    const read = (phrases as Record<string, string>)[serverPhrase(local)];
    expect(read, serverPhrase(local)).toBeDefined();
    expect(viewCommandOf(read)).toEqual(local);
    await ready();
    l.session.command(text);
    expect(l.events().json('command')).toEqual([{ type: 'command', text: serverPhrase(local) }]);
    l.events().message(answer('zoom in'));
    expect(state().asked).toBe(text); // the palette still shows what was typed
  });

  it('acts here, once, while the server is still busy with a question', async () => {
    await ready();
    const before = view(state());
    l.session.command('why is this slow');
    l.session.command('hide tests');
    expect(view(state())).toEqual(EFFECT['hide tests'](before));
    expect(l.events().json('command')).toEqual([{ type: 'command', text: 'why is this slow' }]);
    l.events().message({ type: 'query', command: '', node_ids: [], edge_pairs: [], path: [], candidates: [], answer: 'Because.' });
    expect(state()).toMatchObject({ asked: 'why is this slow', query: { answer: 'Because.' } });
    l.session.command('show all'); // answered: back to the server
    expect(l.events().json('command').at(-1)).toEqual({ type: 'command', text: 'show all' });
  });

  it('leaves view commands in order when only view commands are waiting', async () => {
    await ready();
    l.session.command('show all');
    l.session.command('hide tests');
    expect(l.events().json('command').map((c) => c.text)).toEqual(['show all', 'hide tests']);
  });

  it('pairs answers with the words that asked for them', async () => {
    await ready();
    l.session.command('zoom in');
    l.session.command('zoom out');
    l.events().message({ type: 'error', message: 'busy: one command at a time' });
    l.events().message(answer('zoom in'));
    expect(state().asked).toBe('zoom in');
    l.session.command('nonsense');
    l.events().message({ type: 'error', message: 'I did not understand' });
    l.session.command('overview');
    l.events().message(answer('overview'));
    expect(state().asked).toBe('overview');
  });

  it('sends “follow” beside a question, and pairs an answer that overtakes with its own words', async () => {
    await ready();
    l.session.command('why is this slow');
    l.session.command('follow claude');
    expect(l.events().json('command').map((c) => c.text)).toEqual(['why is this slow', 'follow claude']);
    l.events().message(answer('follow claude', { asked: 'follow claude' }));
    expect(state()).toMatchObject({ follow: 7, asked: 'follow claude' });
    l.events().message(answer('help', { asked: 'why is this slow', answer: 'Because.' }));
    expect(state()).toMatchObject({ asked: 'why is this slow', query: { answer: 'Because.' } });
    // Spoken: the last words heard are not always the ones answered.
    l.session.onVoiceEvent({ type: 'caption', actor: 1, text: 'stop following', partial: false, ts_ms: NOW });
    l.session.onVoiceEvent(answer('help', { asked: 'why is it slow' }));
    expect(state().asked).toBe('why is it slow');
  });

  it('puts a command into words when nobody here said it', () => {
    for (const c of all) expect(describeCommand(c.result.command), c.text).toMatch(/^[a-z][a-z0-9_ ]*$/);
    expect(describeCommand('{"callers":{"target":{"name":"main"},"depth":1}}')).toBe('callers of main');
    expect(describeCommand('{"show_only":{"lang":"type_script","community":3}}')).toBe('show only type script community 3');
    for (const junk of ['', 'focus x', '[]', 'null', '7', '{"a":1,"b":2}', '{"rewind":{}}']) expect(viewCommandOf(junk)).toBeNull();
  });
});
