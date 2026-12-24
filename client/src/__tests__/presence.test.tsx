/** Each browser has its own name, and people who have gone leave the scene. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserName, browserToken, cleanName, GONE_MS, IDLE_FADE_MS, idleOpacity, whoIsHere } from '../presence';
import type { PresenceEvent, ServerEvent } from '../protocol';
import { initialState, reduce, type CsState } from '../store';
import { People } from '../ui/People';
import { Who } from '../ui/Who';
import { smallSnapshot } from './fixtures';
import { hello, live, type Live } from './live';

const ev = (label: string, ids: number[], ts: number, kind: PresenceEvent['kind'] = 'focus'): PresenceEvent => ({
  actor: label.length, actor_label: label, actor_kind: 'human', kind, node_ids: ids, paths: [], text: null, ts_ms: ts,
});
const after = (...events: PresenceEvent[]): CsState =>
  events.reduce((s, e) => reduce(s, { type: 'server', event: { type: 'presence', ...e }, nowMs: e.ts_ms }), initialState({ demo: false, server: 'x', self: 'me' }));
const names = (s: CsState, t: number | null, now: number) => whoIsHere(s, t, now).map((w) => w.actor.label);

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('who is here', () => {
  it('fades after two minutes and is gone after ten', () => {
    expect(idleOpacity(IDLE_FADE_MS)).toBe(1);
    expect(idleOpacity(6 * 60_000)).toBeCloseTo(0.625);
    expect(idleOpacity(GONE_MS)).toBe(0);
    const s = after(ev('ann', [10], 0), ev('me', [11], 0));
    expect(names(s, null, GONE_MS - 1)).toEqual(['me', 'ann']);
    expect(names(s, null, GONE_MS)).toEqual([]);
    // Ourselves by the server's word, not by the name.
    expect(whoIsHere({ ...s, me: 2 }, null, 1).map((w) => w.self)).toEqual([true, false]);
    expect(whoIsHere(s, null, 1).map((w) => w.self)).toEqual([false, false]);
  });

  it('someone who looks at nothing is not drawn, but speaking does not move them', () => {
    expect(names(after(ev('ann', [10], 0), ev('ann', [], 1)), null, 2)).toEqual([]);
    expect(whoIsHere(after(ev('ann', [10], 0), ev('ann', [], 1, 'say')), null, 2)[0].focus).toBe(10);
  });

  it('the server says who is connected: they come with their place, and go at once', () => {
    const list = (s: CsState, ...people: PresenceEvent[]) => reduce(s, { type: 'server', event: { type: 'people', people }, nowMs: 0 });
    let s = list(initialState({ demo: false, server: 'x', self: 'me' }), ev('ann', [10], 5), ev('me', [], 5));
    expect(names(s, null, 6)).toEqual(['ann']);
    s = { ...s, follow: 3 };
    // An older list does not undo what has been seen since.
    s = reduce(s, { type: 'server', event: { type: 'presence', ...ev('ann', [11], 9) }, nowMs: 9 });
    expect(list(s, ev('ann', [10], 5)).actors[3].focus).toBe(11);
    s = list(s, ev('me', [], 5));
    expect(names(s, null, 10)).toEqual([]);
    expect([s.people, s.follow]).toEqual([[2], null]);
  });

  it('the past goes with the run of the server it is from, whose ids then mean others', () => {
    const say = (s: CsState, event: ServerEvent) => reduce(s, { type: 'server', event, nowMs: 0 });
    const list = (...people: PresenceEvent[]): ServerEvent => ({ type: 'people', people });
    let s = say(after(ev('Eve', [10], 0)), hello({ boot: 'a' }));
    s = say(s, { type: 'you', actor: 2, name: 'me' });
    s = say(s, { type: 'caption', actor: 3, text: 'hi', partial: false, ts_ms: 1 });
    s = { ...s, follow: 3, timeline: { ...s.timeline, mode: 'paused', t: 1 } };
    // The same run, after a lost connection or a lag: all is kept.
    s = say(s, hello({ boot: 'a', revision: 2 }));
    expect([names(s, 1, 0), s.follow, s.me]).toEqual([['Eve'], 3, 2]);
    s = say(s, hello({ boot: 'b' }));
    expect(s).toMatchObject({ actors: {}, people: [], presence: [], captions: {}, follow: null, me: null, timeline: { mode: 'live', t: null } });
    s = say(s, list(ev('Fay', [], 5)));
    expect(names(s, 1, 0)).toEqual([]);
    // Whoever left without having done anything is not kept either.
    expect(say(s, list()).actors).toEqual({});
  });

  it('a replay shows who was here at that moment', () => {
    const s = after(ev('ann', [10], 0), ev('ann', [11], 60_000), ev('bobby', [12], 20 * 60_000));
    expect(whoIsHere(s, 30_000, 0).map((w) => w.focus)).toEqual([10]);
    expect(names(s, 20 * 60_000, 0)).toEqual(['bobby']);
  });
});

describe('the People panel', () => {
  const panel = (l: Live) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    act(() => root.render(<People session={l.session} />));
    return { box, close: () => act(() => root.unmount()) };
  };

  it('shows an XR member by a short form of the key, and nobody else once the server is out of reach', () => {
    vi.useFakeTimers();
    const l = live('?name=ann');
    l.events().open();
    l.events().message({ type: 'you', actor: 3, name: 'ann' });
    const key = 'ab'.repeat(32);
    l.events().message({ type: 'people', people: [ev('ann', [], 1), ev('bobby', [], 1), ev(key, [], 1)] });
    const p = panel(l);
    expect(p.box.textContent).toContain('People (3)');
    expect(p.box.textContent).toContain('XR ababab…abab');
    expect(p.box.innerHTML).not.toContain(key);
    act(() => l.events().drop());
    expect(p.box.querySelectorAll('li')).toHaveLength(0);
    expect(p.box.textContent).toContain('Not connected');
    expect(p.box.querySelector('.cs-you')?.textContent).toContain('ann');
    p.close();
    l.session.dispose();
  });

  it('two of one name are two people, told apart by a number that is no part of the name', () => {
    vi.useFakeTimers();
    const l = live('?name=Ann');
    l.events().open();
    l.events().message({ type: 'you', actor: 7, name: 'Ann', number: 2 });
    const ann = (actor: number, label: string, actor_number?: number) => ({ ...ev(label, [], 1), actor, actor_number });
    l.events().message({ type: 'people', people: [ann(7, 'Ann', 2), ann(8, 'Ann'), ann(9, 'Ann', 3), ann(10, 'Ann · 2')] });
    const p = panel(l);
    const read = [...p.box.querySelectorAll('.cs-who')].map((w) => [w.querySelector('.cs-sr')!.textContent, w.querySelector('bdi')!.textContent, w.querySelector('.cs-who-number')?.textContent]);
    expect(read).toEqual([
      ['2nd person called ', 'Ann', '2'],
      ['person ', 'Ann', undefined],
      ['3rd person called ', 'Ann', '3'],
      ['person ', 'Ann · 2', undefined],
    ]);
    // Another window of this browser changed the name.
    act(() => l.events().message({ type: 'people', people: [ann(7, 'Bea')] }));
    expect(l.session.name).toBe('Bea');
    expect(p.box.querySelector('.cs-you')?.textContent).toContain('person Bea');
    p.close();
    l.session.dispose();
  });
});

describe('what an actor is', () => {
  const show = (actor: Parameters<typeof Who>[0]['actor']) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const box = document.createElement('div');
    const root = createRoot(box);
    act(() => root.render(<Who actor={actor} />));
    const out = { text: box.textContent, sign: box.querySelector('path')!.getAttribute('d'), shape: box.firstElementChild!.className };
    act(() => root.unmount());
    return out;
  };

  it('is drawn and said from its kind, whatever its name says', () => {
    const agent = show({ id: 1, label: 'claude-3f9a', kind: 'agent' });
    const fake = show({ id: 2, label: 'my claude-3f9a', kind: 'human' });
    expect([agent.text, fake.text]).toEqual(['agent claude-3f9a', 'person my claude-3f9a']);
    expect(agent.sign).not.toBe(fake.sign);
    expect(agent.shape).not.toBe(fake.shape);
  });
});

describe('names', () => {
  it('a token is made once, and stays through a page that cannot store it', () => {
    const t = browserToken();
    expect(t).toMatch(/^[0-9a-f]{32}$/);
    expect(browserToken()).toBe(t);
    localStorage.setItem('codescape.browser', 'ann');
    expect(browserToken()).toMatch(/^[0-9a-f]{32}$/);
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } });
    expect(browserToken()).toBe(browserToken());
  });

  it('a browser makes one up once and keeps it', () => {
    const first = browserName();
    expect(first).toMatch(/^desktop-[0-9a-f]{4}$/);
    expect(browserName()).toBe(first);
    expect(cleanName('  \u0007 ')).toBeNull();
    expect(cleanName(`x${'y'.repeat(90)}`)).toHaveLength(40);
  });

  it('works when storage is blocked', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } });
    expect(browserName()).toMatch(/^desktop-/);
  });

  it('is sent on joining, and a link can set it', () => {
    vi.useFakeTimers();
    const l = live();
    l.events().open();
    expect(l.events().json()[0]).toEqual({ type: 'hello', name: localStorage.getItem('codescape.name'), kind: 'human', browser: localStorage.getItem('codescape.browser') });
    for (const kind of ['events', 'voice', 'positions'] as const) expect(l.session.socketUrl(kind)).not.toMatch(/name=|browser/);
    l.session.dispose();
    const named = live('?name=ann');
    expect(named.session.name).toBe('ann');
    named.session.dispose();
  });

  it('can be changed in the panel, and the place stays', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const l = live('?name=ann');
    l.events().open();
    l.events().message(hello());
    await l.landSnapshot(smallSnapshot());
    l.session.store.dispatch({ type: 'select', id: 100 });
    const before = l.events().json().length;
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    act(() => root.render(<People session={l.session} />));
    act(() => [...box.querySelectorAll('button')].find((b) => b.textContent === 'change')!.click());
    const input = box.querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, ' Ann B ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => box.querySelector('form')!.requestSubmit());
    expect(l.events().json().slice(before)).toEqual([
      { type: 'hello', name: 'Ann B', kind: 'human' },
    ]);
    expect(box.querySelector('input')).toBeNull();
    expect(document.activeElement?.textContent).toBe('change');
    expect(box.textContent).toContain('Ann B');
    expect(localStorage.getItem('codescape.name')).toBe('Ann B');
    // The server has the last word, and a reconnection uses it.
    act(() => l.events().message({ type: 'you', actor: 7, name: 'Ann' }));
    expect(box.textContent).toContain('You are Ann');
    expect(localStorage.getItem('codescape.name')).toBe('Ann');
    expect(l.session.introduction()).toMatchObject({ name: 'Ann' });
    act(() => l.events().message({ type: 'you', actor: 8, name: 'guest' }));
    expect(localStorage.getItem('codescape.name')).toBe('Ann');
    act(() => root.unmount());
    l.session.dispose();
  });

  it('a link sets the name for this visit only, whatever the server makes of it', () => {
    vi.useFakeTimers();
    localStorage.setItem('codescape.name', 'mine');
    const l = live('?name=ann%3Cb%3E');
    l.events().open();
    l.events().message({ type: 'you', actor: 7, name: 'annb' });
    expect(l.session.name).toBe('annb');
    expect(localStorage.getItem('codescape.name')).toBe('mine');
    l.session.dispose();
  });

  it('keep the joiners some scripts are spelt with, and cannot hide or reverse text', () => {
    expect(cleanName('علی\u200cرضا')).toBe('علی\u200cرضا');
    expect(cleanName('a\u202eb\u200b\n c')).toBe('ab c');
    expect([...cleanName('\u{1f600}'.repeat(60))!]).toHaveLength(40);
  });
});
