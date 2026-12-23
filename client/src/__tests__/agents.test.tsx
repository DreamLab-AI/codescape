/** Agents on the map: who they are, what they are doing, and when they have gone. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentRows, familyId, feedNotice, shortName, stackTags } from '../agents';
import { agentNodes, whoIsHere } from '../presence';
import { parseServerEvent, type PresenceEvent } from '../protocol';
import { createStore, initialState, installStore, reduce, type CsState } from '../store';
import { Agents } from '../ui/Agents';
import { smallSnapshot } from './fixtures';
import { hello, live } from './live';

const ids: Record<string, number> = { 'claude-aaaa': 901, 'claude-aaaa/Explore-7c2b': 902, 'claude-bbbb': 903 };
const ev = (label: string, action: string, ts: number, node?: number, path?: string): PresenceEvent => ({
  actor: ids[label], actor_label: label, actor_kind: 'agent', kind: action === 'left' ? 'focus' : node ? 'query' : 'say',
  node_ids: node ? [node] : [], paths: path ? [path] : [], text: null, ts_ms: ts,
  agent: { action, ...(label.includes('/') ? { parent: label.split('/')[0] } : {}) },
});
const start = () => initialState({ demo: false, server: 'x', self: 'me' });
const send = (s: CsState, ...events: PresenceEvent[]) =>
  events.reduce((a, e) => reduce(a, { type: 'server', event: { type: 'presence', ...e }, nowMs: e.ts_ms }), s);
const roster = (s: CsState, agents: PresenceEvent[], feed = true, last: number | null = agents.at(-1)?.ts_ms ?? null) =>
  reduce(s, { type: 'server', event: { type: 'roster', agents, feed, last_activity_ms: last }, nowMs: 0 });
const names = (s: CsState, now = 100) => agentRows(s.actors, now).map((r) => `${'  '.repeat(r.depth)}${r.name}`);

afterEach(() => vi.unstubAllGlobals());

describe('agents', () => {
  it('subagents sit under their session, named shortly and coloured alike', () => {
    const s = send(start(), ev('claude-bbbb', 'run', 3), ev('claude-aaaa', 'edit', 1, 10, 'src/a.rs'), ev('claude-aaaa/Explore-7c2b', 'read', 2, 11, 'src/b.rs'));
    expect(names(s)).toEqual(['claude-aaaa', '  Explore-7c2b', 'claude-bbbb']);
    expect(shortName('claude-aaaa/Explore-7c2b')).toBe('Explore-7c2b');
    expect(familyId(s.actors[902], s.actors)).toBe(901);
    expect(familyId(s.actors[903], s.actors)).toBe(903);
    expect(agentRows(s.actors, 100)[0]).toMatchObject({ doing: 'editing', file: 'a.rs', quiet: false });
  });

  it('a command keeps the agent where it was, and says nothing about a file', () => {
    const s = send(start(), ev('claude-aaaa', 'edit', 1, 10, 'src/a.rs'), ev('claude-aaaa', 'run', 2));
    expect(s.actors[901].focus).toBe(10);
    expect(agentRows(s.actors, 3)[0]).toMatchObject({ doing: 'running a command', file: null });
  });

  it('an idle agent is marked quiet, and one long silent is not listed', () => {
    const s = send(start(), ev('claude-aaaa', 'idle', 0));
    expect(agentRows(s.actors, 1)[0]).toMatchObject({ doing: 'idle', quiet: true });
    const busy = send(start(), ev('claude-aaaa', 'run', 0));
    expect(agentRows(busy.actors, 3 * 60_000)[0].quiet).toBe(true);
    expect(agentRows(busy.actors, 10 * 60_000)).toEqual([]);
  });

  it('a departed agent leaves the list and the map, but stays in the replay', () => {
    let s = send(start(), ev('claude-aaaa', 'read', 1000, 10));
    s = reduce(s, { type: 'follow', actor: 901 });
    s = send(s, ev('claude-aaaa', 'left', 2000));
    expect(names(s, 2001)).toEqual([]);
    expect(whoIsHere(s, null, 2001)).toEqual([]);
    expect(whoIsHere(s, 1500, 0).map((w) => w.focus)).toEqual([10]);
    expect(s.follow).toBeNull();
  });

  it('an event that arrives late does not undo a newer one', () => {
    const s = send(start(), ev('claude-aaaa', 'idle', 20), ev('claude-aaaa', 'run', 10, 10));
    expect(agentRows(s.actors, 21)[0].doing).toBe('idle');
    expect(s.actors[901].focus).toBeNull();
  });

  it('a roster shows who is here on connect, once, and drops who is not', () => {
    const events = [ev('claude-aaaa', 'read', 1, 10, 'src/a.rs'), ev('claude-aaaa', 'run', 2)];
    let s = roster(start(), events);
    s = roster(s, events);
    expect(s.presence).toHaveLength(2);
    expect(s.actors[901].focus).toBe(10);
    s = roster(s, []);
    expect(names(s)).toEqual([]);
    expect(parseServerEvent('{"type":"roster","agents":[],"feed":false,"last_activity_ms":null}')?.type).toBe('roster');
  });

  it('says when there is no feed, so silence is not read as idle agents', () => {
    expect(feedNotice(null, 0, 0)).toBeNull(); // an older server
    expect(feedNotice({ on: false, lastMs: null }, 0, 0)).toMatch(/No agent feed/);
    expect(feedNotice({ on: true, lastMs: null }, 0, 0)).toMatch(/No agent feed.*nothing/i);
    expect(feedNotice({ on: true, lastMs: 0 }, 0, 25 * 60_000)).toBe('No agents here now. Last activity 25 min ago.');
    expect(feedNotice({ on: true, lastMs: 0 }, 2, 1000)).toBeNull();
    const s = send(roster(start(), []), ev('claude-aaaa', 'run', 5));
    expect(s.feed).toEqual({ on: true, lastMs: 5 });
  });

  it('following is stopped by choosing something else', () => {
    let s = send(start(), ev('claude-aaaa', 'read', 1, 10));
    s = reduce(s, { type: 'follow', actor: 901 });
    expect([s.follow, s.selection]).toEqual([901, 10]);
    s = send(s, ev('claude-aaaa', 'read', 2, 11));
    expect([s.follow, s.selection]).toEqual([901, 11]);
    s = reduce(s, { type: 'select', id: 100 });
    expect(s.follow).toBeNull();
    expect(send(s, ev('claude-aaaa', 'read', 3, 10)).selection).toBe(100);
  });

  it('the panel follows on a press', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const now = Date.now();
    const store = createStore(start());
    installStore(store);
    store.dispatch({ type: 'server', event: { type: 'presence', ...ev('claude-aaaa', 'edit', now, 10, 'src/a.rs') }, nowMs: now });
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    act(() => root.render(<Agents />));
    expect(box.textContent).toContain('claude-aaaa');
    expect(box.textContent).toContain('editing a.rs');
    const row = () => box.querySelector<HTMLButtonElement>('button.cs-agent')!;
    act(() => row().click());
    expect(store.getState().follow).toBe(901);
    expect(row().getAttribute('aria-pressed')).toBe('true');
    act(() => row().click());
    expect(store.getState().follow).toBeNull();
    act(() => root.unmount());
  });
});

describe('where agents are stays visible at overview', () => {
  it('opens the files they are in and have just been in, not those of people or the departed', () => {
    let s = send(start(), ev('claude-aaaa', 'read', 1000, 10), ev('claude-aaaa', 'read', 2000, 11), ev('claude-bbbb', 'read', 2000, 12));
    s = send(s, ev('claude-bbbb', 'left', 3000));
    s = reduce(s, { type: 'server', event: { type: 'presence', actor: 5, actor_label: 'ann', actor_kind: 'human', kind: 'focus', node_ids: [13], paths: [], text: null, ts_ms: 3000 }, nowMs: 0 });
    expect([...agentNodes(s, 4000)].sort()).toEqual([10, 11]);
    expect([...agentNodes(s, 11 * 60_000)]).toEqual([]);
  });

  it('asks the server to stream files while an agent is there', async () => {
    vi.useFakeTimers();
    const l = live();
    l.events().open();
    l.events().message(hello());
    await l.landSnapshot(smallSnapshot());
    const tiers = () => l.events().json('view').map((v) => v.tier);
    expect(tiers().at(-1)).toBe('l0');
    l.events().message({ type: 'presence', ...ev('claude-aaaa', 'read', Date.now(), 10) });
    expect(tiers().at(-1)).toBe('l1');
    l.events().message({ type: 'presence', ...ev('claude-aaaa', 'left', Date.now() + 1) });
    expect(tiers().at(-1)).toBe('l0');
    l.session.dispose();
    vi.useRealTimers();
  });
});

describe('name tags', () => {
  it('are stacked upwards until none overlaps another', () => {
    const boxes = [0, 1, 2, 3].map((i) => ({ x: 100 + i * 5, y: 200, w: 80, h: 20 }));
    boxes.push({ x: 600, y: 200, w: 80, h: 20 });
    const dy = stackTags(boxes);
    expect(dy[4]).toBe(0);
    const tops = [0, 1, 2, 3].map((i) => boxes[i].y + dy[i]).sort((a, b) => a - b);
    for (let i = 1; i < tops.length; i++) expect(tops[i] - tops[i - 1]).toBeGreaterThanOrEqual(20);
    expect(Math.max(...dy)).toBeLessThanOrEqual(0);
  });
});
