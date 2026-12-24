/** What an agent did: one record of the server's as a list, a path and an answer. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentNodes } from '../presence';
import type { PresenceEvent } from '../protocol';
import type { Actor, CsState } from '../store';
import { clock, howMuch, howOften, onMap, WINDOW, workPath, workRows, workWindow, type AgentWork } from '../work';
import { Agents } from '../ui/Agents';
import { Work } from '../ui/Work';
import { trailsOf } from '../scene/Presence';
import { legStrength } from '../scene/WorkPath';
import commands from './fixtures/commands.json';
import { estate } from './fixtures';
import { flush, hello, live, type Live } from './live';

const T = new Date(2026, 11, 24, 14, 0, 0).getTime();
const MIN = 60_000;
const FILES: [string, number][] = [['src/a.rs', 10], ['src/deep/b.rs', 20], ['lib/c.rs', 5]];
/** a read, b read, b changed twice, a read, c read. */
const work = (over: Partial<AgentWork> = {}): AgentWork => ({
  id: 901, label: 'claude-3f9a', here: true, from_ms: T, to_ms: T + 9 * MIN, changed: 1, read: 2,
  files: [{ path: 'src/a.rs', node: 100 }, { path: 'src/deep/b.rs', node: 101 }, { path: 'lib/c.rs', node: 102 }],
  steps: ([[0, 0, false], [1, 2, false], [1, 3, true], [1, 4, true], [0, 5, false], [2, 9, false]] as [number, number, boolean][]).map(([file, m, changed]) => ({ file, ts_ms: T + m * MIN, changed })),
  gone: 0, omitted: 0, unlisted: 0, cut: false, unmapped: 0, subagents: [], ...over,
});

describe('the record', () => {
  it('gives a row to each file, in the order the agent came to them', () => {
    const rows = workRows(work(), null);
    expect(rows.map((r) => [r.n, r.path, r.changed, r.read])).toEqual([[1, 'src/a.rs', 0, 2], [2, 'src/deep/b.rs', 2, 1], [3, 'lib/c.rs', 0, 1]]);
    expect(rows.map(howOften)).toEqual(['read 2×', 'changed 2×, read', 'read']);
    expect(howMuch(work())).toBe('changed 1 file, read 2 others');
    expect(howMuch({ changed: 0, read: 0 })).toBe('no files on this map');
  });

  it('is cut at the moment of a replay', () => {
    expect(workRows(work(), T + 2 * MIN).map((r) => [r.n, r.changed])).toEqual([[1, 0], [2, 0]]);
    expect(workPath(work(), T + 2 * MIN)).toEqual([[100, 101]]);
    expect(workRows(work(), T - 1)).toEqual([]);
  });

  it('draws a way that was gone twice once, where it was gone last', () => {
    expect(workPath(work(), null)).toEqual([[101, 100], [100, 102]]);
    const many = Array.from({ length: 900 }, (_, k) => ({ file: k % 3, ts_ms: T + k, changed: false }));
    expect(workPath(work({ steps: many }), null)).toHaveLength(3);
  });

  it('names no file that has left the map, at no moment, and joins none over it', () => {
    const w = onMap(work(), (n) => n !== 101);
    expect([w.gone, w.steps.map((s) => s.file)]).toEqual([1, [0, null, null, null, 0, 2]]);
    expect(workRows(w, null).map((r) => [r.n, r.path])).toEqual([[1, 'src/a.rs'], [2, 'lib/c.rs']]);
    expect(workRows(w, T + 3 * MIN).map((r) => r.path)).toEqual(['src/a.rs']);
    expect(workPath(w, T + 5 * MIN)).toEqual([]);
    expect(workPath(w, null)).toEqual([[100, 102]]);
    const whole = work();
    expect(onMap(whole, () => true)).toBe(whole);
  });

  it('lets the live trails rest over a part of a long path only', () => {
    const actors = [{ id: 901 }] as Actor[];
    const seen = [100, 101].map((n, k) => ({ actor: 901, node_ids: [n], ts_ms: T + k })) as PresenceEvent[];
    expect(trailsOf(actors, seen, T + 2, window(work(), null).whole).map((t) => t.nodes.length)).toEqual([2]);
    expect(trailsOf(actors, seen, T + 2, window(long(260), null).whole)).toEqual([]);
  });

  it('fades the way behind the agent', () => {
    expect(legStrength(0, 1)).toBe(1);
    expect(legStrength(6, 7)).toBeCloseTo(0.4);
  });

  const long = (files: number, steps = files) =>
    work({ files: Array.from({ length: files }, (_, k) => ({ path: `f${k}`, node: 1000 + k })), steps: Array.from({ length: steps }, (_, k) => ({ file: (k * (1 + Math.floor(k / files))) % files, ts_ms: T + k, changed: false })) });
  const window = (w: AgentWork, at: number | null) => workWindow(workRows(w, null), workPath(w, null), at);

  it('draws a short history whole, and of a long one the files round a row, joined in the order of the list', () => {
    expect(window(work(), null)).toEqual({ whole: true, from: 0, to: 3, legs: workPath(work(), null) });
    const w = work({ files: long(260).files, steps: long(260).files.map((_, k) => ({ file: k, ts_ms: T + k, changed: false })) });
    const end = window(w, null);
    expect([end.whole, end.from, end.to, end.legs.length]).toEqual([false, 260 - WINDOW, 260, WINDOW - 1]);
    expect(end.legs.at(-1)).toEqual([1258, 1259]);
    expect([window(w, 0).from, window(w, 100).from, window(w, 259).to]).toEqual([0, 100 - WINDOW / 2, 260]);
    // Few files, but gone to and fro too often to be followed.
    const busy = long(19, 900);
    expect(workPath(busy, null).length).toBeGreaterThan(24);
    expect(window(busy, null)).toMatchObject({ whole: false, to: workRows(busy, null).length });
  });

  it('says the day of another day', () => {
    expect(clock(T, T + MIN)).toBe('14:00');
    expect(clock(T, T + 24 * 60 * MIN)).toBe('24 Dec 14:00');
  });
});

describe('the panel', () => {
  let l: Live;
  let root: Root;
  let box: HTMLElement;
  let served: Record<string, unknown>;
  const state = (): CsState => l.session.store.getState();
  const press = (el: Element | null | undefined) => act(async () => (el as HTMLElement).click());
  const key = (k: string) => act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
  const button = (text: string) => [...box.querySelectorAll('button')].find((b) => b.textContent!.includes(text) || b.getAttribute('aria-label') === text);
  const steps = () => [...box.querySelectorAll<HTMLButtonElement>('.cs-step')];
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); await flush(); });
  const event = (id: number, label: string, action: string, ts: number, node = 100) => ({ type: 'presence', actor: id, actor_label: label, actor_kind: 'agent', kind: action === 'left' ? 'focus' : 'query', node_ids: action === 'left' ? [] : [node], paths: [], text: null, ts_ms: ts, agent: { action } });

  beforeEach(async () => {
    vi.useFakeTimers({ now: T + 10 * MIN });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    served = {};
    l = live('?repo=test', (url) => served[new URL(url, 'http://x').pathname]);
    await l.landSnapshot(estate(FILES));
    l.events().open();
    l.events().message(hello({ boot: 'a' }));
    l.events().message({ type: 'roster', agents: [event(901, 'claude-3f9a', 'read', T + 9 * MIN)], feed: true, last_activity_ms: T });
    box = document.body.appendChild(document.createElement('div'));
    root = createRoot(box);
    await act(async () => root.render(<><Agents session={l.session} /><Work session={l.session} /></>));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    box.remove();
    l.session.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('opens from the list of agents, and a row leads to its place', async () => {
    served['/api/agents/901'] = work({ unmapped: 2 });
    const opener = button('What claude-3f9a did')!;
    opener.focus();
    const cue = state().cameraCue.n;
    await press(opener);
    expect(document.activeElement).toBe(box.querySelector('.cs-work'));
    await settle();
    expect(state().cameraCue).toEqual({ kind: 'work', n: cue + 1 });
    expect(box.querySelector('.cs-work')!.textContent).toContain('changed 1 file, read 2 others · 14:00 to 14:09 · here now');
    expect(box.textContent).toContain('2 actions on files that were not on the map');
    expect(steps().map((b) => b.querySelector('.cs-num')!.textContent! + b.querySelector('.cs-step-name')!.textContent)).toEqual(['1a.rs', '2b.rs', '3c.rs']);
    expect([...agentNodes(state(), T)].sort()).toEqual([100, 101, 102]);
    await press(steps()[1]);
    expect([state().selection, state().cameraCue.kind]).toEqual([101, 'focus']);
    expect(steps()[1].getAttribute('aria-current')).toBe('true');
    expect(box.querySelector('.cs-step-times')!.textContent).toBe(
      'read 14:02:00 · changed 14:03:00 · changed 14:04:00“Changed” is changed or tried to change: a failed edit is reported like any other.',
    );
    // The list stays, and closing it goes back to where it was opened.
    await press(button('Close what the agent did'));
    expect(state().work).toBeNull();
  });

  it('is one stop for the Tab key, with the arrows inside, and Escape closes only it', async () => {
    served['/api/agents/901'] = work();
    const opener = button('What claude-3f9a did')!;
    opener.focus();
    await press(opener);
    await settle();
    l.session.store.dispatch({ type: 'select', id: 100 });
    await settle();
    expect(steps().map((b) => b.tabIndex)).toEqual([0, -1, -1]);
    act(() => steps()[0].focus());
    await key('ArrowDown');
    expect(document.activeElement).toBe(steps()[1]);
    expect(steps().map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
    await key('End');
    await key('ArrowDown');
    expect(document.activeElement).toBe(steps()[2]);
    await key('Home');
    expect(document.activeElement).toBe(steps()[0]);
    const outside = vi.fn();
    window.addEventListener('keydown', outside);
    await key('Escape');
    window.removeEventListener('keydown', outside);
    expect(outside).not.toHaveBeenCalled();
    expect([state().work, state().selection]).toEqual([null, 100]);
    expect(document.activeElement).toBe(opener);
  });

  it('follows an agent that works, asking at most every second', async () => {
    const asks = () => l.fetched.filter((u) => u.includes('/api/agents/901')).length;
    served['/api/agents/901'] = work();
    await press(button('What claude-3f9a did'));
    await settle();
    expect(asks()).toBe(1);
    const cue = state().cameraCue.n;
    const more = work();
    served['/api/agents/901'] = { ...more, steps: [...more.steps, { file: 2, ts_ms: T + 11 * MIN, changed: true }] };
    for (let k = 0; k < 20; k++) await act(async () => l.events().message(event(901, 'claude-3f9a', 'read', T + 11 * MIN + k)));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(asks()).toBe(2);
    expect(steps()[2].textContent).toContain('changed, read');
    expect(state().cameraCue.n).toBe(cue);
  });

  it('shows one that has gone, from the list the server keeps, and its subagents', async () => {
    const sub = { id: 903, label: 'claude-1111/Explore-1', parent: 'claude-1111', here: false, from_ms: T, to_ms: T, changed: 0, read: 1 };
    const gone = work({ id: 902, label: 'claude-1111', here: false, subagents: [sub] });
    served['/api/agents'] = { agents: [gone, work()] };
    served['/api/agents/902'] = gone;
    served['/api/agents/903'] = work({ ...sub, parent_id: 902, subagents: [] });
    await press(button('show agents that have gone'));
    await settle();
    const list = box.querySelector('[aria-label="Agents that have gone"]')!;
    expect(list.querySelectorAll('li')).toHaveLength(1);
    await press(list.querySelector('button'));
    await settle();
    expect(box.querySelector('.cs-work')!.textContent).toContain('gone');
    expect(button('follow')).toBeUndefined();
    await press(button('Explore-1'));
    await settle();
    expect(box.querySelector('.cs-work bdi')!.textContent).toBe('claude-1111/Explore-1');
    await press(button('its session'));
    expect(state().work!.actor).toBe(902);
  });

  it('drops the name of a file that leaves the map, and asks again when the map changes', async () => {
    served['/api/agents/901'] = work({ gone: 1 });
    await press(button('What claude-3f9a did'));
    await settle();
    const asks = () => l.fetched.filter((u) => u.includes('/api/agents/901')).length;
    const panel = () => box.querySelector('.cs-work')!.textContent;
    expect(panel()).toContain('c.rs');
    expect(panel()).toContain('1 file that is no longer on the map: counted, not named.');
    const revision = state().model!.snapshot.revision;
    await act(async () => l.session.store.dispatch({ type: 'server', nowMs: T, event: { type: 'delta', from_revision: revision, to_revision: revision + 1, generated_at_ms: T, added_nodes: [], changed_nodes: [], removed_nodes: [102], added_edges: [], removed_edges: [], changed_paths: [] } }));
    expect(panel()).not.toContain('c.rs');
    expect(panel()).toContain('2 files that are no longer on the map');
    // Nor at a moment when it was there.
    await act(async () => l.session.store.dispatch({ type: 'timeline', patch: { mode: 'paused', t: T + 9 * MIN } }));
    expect(panel()).not.toContain('c.rs');
    expect(panel()).toContain('1 action on files that are no longer on the map.');
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(asks()).toBe(2);
  });

  it('says of a moment whose actions are not kept that they are not, and lists who had come by then', async () => {
    const sub = (id: number, from_ms: number) => ({ id, label: `claude-3f9a/Explore-${id}`, parent: 'claude-3f9a', here: false, from_ms, to_ms: from_ms, changed: 0, read: 1 });
    served['/api/agents/901'] = work({ from_ms: T - 60 * MIN, omitted: 1500, unlisted: 4, subagents: [sub(1, T - 50 * MIN), sub(2, T + 3 * MIN)] });
    await press(button('What claude-3f9a did'));
    await settle();
    const panel = () => box.querySelector('.cs-work')!.textContent;
    expect(panel()).toContain('4 earlier files are not listed');
    expect(panel()).toContain('Its subagents (2)');
    const go = (t: number) => act(async () => l.session.store.dispatch({ type: 'timeline', patch: { mode: 'paused', t } }));
    await go(T - MIN);
    expect(panel()).toContain('What it did before 14:00:00 is not kept.');
    expect(panel()).not.toContain('no files on this map');
    expect(panel()).toContain('Its subagents (1)');
    expect(panel()).toContain('with all they did until now');
    await go(T - 61 * MIN);
    expect(panel()).toContain('It had not come yet.');
    expect(panel()).not.toContain('Its subagents');
    await go(T + 2 * MIN);
    expect(panel()).not.toContain('is not kept');
  });

  it('says so when the server cannot tell, and forgets the last run of it', async () => {
    await press(button('What claude-3f9a did'));
    await settle();
    expect(box.querySelector('.cs-work [role=status]')!.textContent).toContain('404');
    await act(async () => l.events().message(hello({ boot: 'b' })));
    expect(state().work).toBeNull();
  });

  it('opens for the question, typed or spoken; for several it opens the list', async () => {
    const asked = commands.find((c) => c.variant === 'what_did')!;
    served['/api/agents/901'] = work();
    served['/api/agents'] = { agents: [] };
    const answer = (actors: number[]) => act(async () => l.events().message({ type: 'query', ...asked.result, actors }));
    await answer([]);
    expect(state().work).toBeNull();
    await answer([901]);
    expect(state().work!.actor).toBe(901);
    expect([state().asked, state().selection]).toEqual(['what did claude do', null]);
    await answer([902, 903]);
    expect([state().work!.actor, state().earlier]).toEqual([901, true]);
  });

  it('holds with hundreds of files', async () => {
    const files = Array.from({ length: 600 }, (_, k) => ({ path: `src/f${k}.rs`, node: 100 + (k % 3) }));
    served['/api/agents/901'] = work({ files, steps: Array.from({ length: 2000 }, (_, k) => ({ file: k % 600, ts_ms: T + k, changed: k % 5 === 0 })), omitted: 1500 });
    await press(button('What claude-3f9a did'));
    await settle();
    expect(steps()).toHaveLength(600);
    expect(steps().filter((b) => b.tabIndex === 0)).toHaveLength(1);
    expect(box.textContent).toContain('1,500 earlier actions are not listed');
    const shown = () => box.querySelector('.cs-window')!.textContent;
    expect(shown()).toBe('On the map: files 585 to 600 of 600');
    expect(box.querySelector('.cs-window')!.getAttribute('role')).toBe('status');
    // The Tab key comes to where the map is, and one arrow goes one row from there.
    expect(steps()[599].tabIndex).toBe(0);
    act(() => steps()[599].focus());
    await key('ArrowUp');
    expect(document.activeElement).toBe(steps()[598]);
    expect(shown()).toBe('On the map: files 585 to 600 of 600');
    // The arrows take the map along, and the walked file is marked on it.
    act(() => steps()[0].focus());
    await key('Home');
    expect(shown()).toBe('On the map: files 1 to 16 of 600');
    for (let k = 0; k < 20; k++) await key('ArrowDown');
    expect(shown()).toBe('On the map: files 13 to 28 of 600');
    expect(state().hover).toBe(102);
    await key('Escape');
    expect(state().hover).toBeNull();
  });

  it('moves the map along as the list is scrolled, and says what a change may be', async () => {
    const files = Array.from({ length: 100 }, (_, k) => ({ path: `src/f${k}.rs`, node: 100 + (k % 3) }));
    served['/api/agents/901'] = work({ files, steps: files.map((_, k) => ({ file: k, ts_ms: T + k, changed: true })) });
    await press(button('What claude-3f9a did'));
    await settle();
    const panel = box.querySelector('.cs-work')!;
    let top = 0;
    const rect = (y: number, h: number) => ({ top: y, bottom: y + h }) as DOMRect;
    panel.getBoundingClientRect = () => rect(0, 400);
    box.querySelector('.cs-work-head')!.getBoundingClientRect = () => rect(0, 80);
    [...box.querySelectorAll('.cs-steps > li')].forEach((li, k) => (li.getBoundingClientRect = () => rect(80 + k * 40 - top, 40)));
    const scroll = (y: number) => act(async () => { top = y; panel.dispatchEvent(new Event('scroll')); await vi.advanceTimersByTimeAsync(20); });
    await scroll(0);
    expect(state().work!.at).toBe(4);
    await scroll(2000);
    expect(state().work!.at).toBe(54);
    expect(steps()[54].tabIndex).toBe(0);
    expect(box.querySelector('.cs-window')!.textContent).toBe('On the map: files 47 to 62 of 100');
    await scroll(3680);
    expect(state().work!.at).toBeNull();
    // A key moves the list too, and the map stays where the key led, however late the scrolling comes.
    act(() => box.querySelectorAll<HTMLElement>('.cs-step')[0].focus());
    await key('Home');
    await key('ArrowDown');
    await scroll(400);
    expect(state().work!.at).toBe(1);
    panel.dispatchEvent(new Event('wheel', { bubbles: true }));
    await scroll(2000);
    expect(state().work!.at).toBe(54);
  });
});
