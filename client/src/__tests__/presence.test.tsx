/** Each browser has its own name, and people who have gone leave the scene. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserName, cleanName, GONE_MS, IDLE_FADE_MS, idleOpacity, whoIsHere } from '../presence';
import type { PresenceEvent } from '../protocol';
import { initialState, reduce, type CsState } from '../store';
import { People } from '../ui/People';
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
    expect(whoIsHere(s, null, 1).map((w) => w.self)).toEqual([true, false]);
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
    const key = 'ab'.repeat(32);
    l.events().message({ type: 'people', people: [ev('ann', [], 1), ev('bobby', [], 1), ev(key, [], 1)] });
    const p = panel(l);
    expect(p.box.textContent).toContain('People (3)');
    expect(p.box.textContent).toContain('XR ababab…abab');
    expect(p.box.innerHTML).not.toContain(key);
    act(() => l.events().drop());
    expect(p.box.querySelectorAll('li')).toHaveLength(0);
    expect(p.box.textContent).toContain('Not connected');
    expect(p.box.textContent).toContain('You are ann');
    p.close();
    l.session.dispose();
  });
});

describe('names', () => {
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
    expect(l.events().json('hello')[0].name).toBe(localStorage.getItem('codescape.name'));
    l.session.dispose();
    const named = live('?name=ann');
    expect(named.session.name).toBe('ann');
    named.session.dispose();
  });

  it('can be changed in the panel: the old name leaves first, then the new one arrives', async () => {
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
      { type: 'focus', node_id: 0 },
      { type: 'hello', name: 'Ann B', kind: 'human' },
      { type: 'focus', node_id: 100 },
    ]);
    expect(box.querySelector('input')).toBeNull();
    expect(document.activeElement?.textContent).toBe('change');
    expect(box.textContent).toContain('Ann B');
    expect(localStorage.getItem('codescape.name')).toBe('Ann B');
    expect(new URL(l.session.socketUrl('voice')).searchParams.get('name')).toBe('Ann B');
    // The server has the last word, and a reconnection uses it.
    act(() => l.events().message({ type: 'you', actor: 7, name: 'Ann' }));
    expect(box.textContent).toContain('You are Ann');
    expect(localStorage.getItem('codescape.name')).toBe('Ann');
    expect(new URL(l.session.socketUrl('events')).searchParams.get('name')).toBe('Ann');
    act(() => l.events().message({ type: 'you', actor: 8, name: 'guest-1' }));
    expect(localStorage.getItem('codescape.name')).toBe('Ann');
    act(() => root.unmount());
    l.session.dispose();
  });

  it('a guest comes back as a new guest, but a name that only begins like one is kept', () => {
    vi.useFakeTimers();
    const l = live();
    l.events().open();
    l.events().message({ type: 'you', actor: 7, name: 'guest-of-honour' });
    expect(localStorage.getItem('codescape.name')).toBe('guest-of-honour');
    l.events().message({ type: 'you', actor: 8, name: 'guest-12' });
    expect(localStorage.getItem('codescape.name')).toBe('guest-of-honour');
    const asked = (kind: 'events' | 'voice') => new URL(l.session.socketUrl(kind)).searchParams.get('name');
    expect([asked('events'), asked('voice')]).toEqual([null, 'guest-12']);
    l.events().drop();
    vi.advanceTimersByTime(60_000);
    l.events().open();
    expect(l.events().json('hello')).toEqual([]);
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

  it('cannot hide or reverse text', () => {
    expect(cleanName('a\u202eb\u200b\n c')).toBe('ab c');
    expect([...cleanName('\u{1f600}'.repeat(60))!]).toHaveLength(40);
  });
});
