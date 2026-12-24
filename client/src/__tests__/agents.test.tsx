/** Agents on the map: who they are, what they are doing, and when they have gone. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentRows, familyId, feedNotice, placeTags, shortName, TAG_LIFT, type TagBox } from '../agents';
import { agentNodes, whoIsHere } from '../presence';
import { FramePipeline } from '../net/FramePipeline';
import { FrameState } from '../scene/frameState';
import { parseServerEvent, type PresenceEvent } from '../protocol';
import { createStore, initialState, installStore, PRESENCE_CAP, reduce, type CsState } from '../store';
import { Agents } from '../ui/Agents';
import { PlacePanel } from '../ui/PlacePanel';
import { Repos } from '../ui/Repos';
import { estate, smallSnapshot } from './fixtures';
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
const anywhere = () => true;
const names = (s: CsState, now = 100) => agentRows(s.actors, now, anywhere).map((r) => `${'  '.repeat(r.depth)}${r.name}`);

afterEach(() => vi.unstubAllGlobals());

describe('agents', () => {
  it('subagents sit under their session, named shortly and coloured alike', () => {
    const s = send(start(), ev('claude-bbbb', 'run', 3), ev('claude-aaaa', 'edit', 1, 10, 'src/a.rs'), ev('claude-aaaa/Explore-7c2b', 'read', 2, 11, 'src/b.rs'));
    expect(names(s)).toEqual(['claude-aaaa', '  Explore-7c2b', 'claude-bbbb']);
    expect(shortName('claude-aaaa/Explore-7c2b')).toBe('Explore-7c2b');
    expect(familyId(s.actors[902], s.actors)).toBe(901);
    expect(familyId(s.actors[903], s.actors)).toBe(903);
    expect(agentRows(s.actors, 100, anywhere)[0]).toMatchObject({ doing: 'editing', file: 'a.rs', quiet: false });
  });

  it('a command keeps the agent where it was, and says nothing about a file', () => {
    const s = send(start(), ev('claude-aaaa', 'edit', 1, 10, 'src/a.rs'), ev('claude-aaaa', 'run', 2));
    expect(s.actors[901].focus).toBe(10);
    expect(agentRows(s.actors, 3, anywhere)[0]).toMatchObject({ doing: 'running a command', file: null });
  });

  it('an idle agent is marked quiet, and one long silent is not listed', () => {
    const s = send(start(), ev('claude-aaaa', 'idle', 0));
    expect(agentRows(s.actors, 1, anywhere)[0]).toMatchObject({ doing: 'idle', quiet: true });
    const busy = send(start(), ev('claude-aaaa', 'run', 0));
    expect(agentRows(busy.actors, 3 * 60_000, anywhere)[0].quiet).toBe(true);
    expect(agentRows(busy.actors, 10 * 60_000, anywhere)).toEqual([]);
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
    expect(agentRows(s.actors, 21, anywhere)[0].doing).toBe('idle');
    expect(s.actors[901].focus).toBeNull();
  });

  it('a late event takes its place in time, so trails and the replay stay in order', () => {
    const now = 1_000_000;
    let s = send(start(), ev('claude-aaaa', 'read', now - 1000, 10), ev('claude-aaaa', 'read', now, 11), ev('claude-aaaa', 'read', now - 200_000, 12));
    expect(s.presence.map((e) => e.ts_ms)).toEqual([now - 200_000, now - 1000, now]);
    expect([...agentNodes(s, now)].sort()).toEqual([10, 11]);
    for (let k = 0; k < PRESENCE_CAP + 5; k++) s = send(s, ev('claude-aaaa', 'read', now - 1 - (k % 7), 20 + k));
    expect(s.presence).toHaveLength(PRESENCE_CAP);
  });

  it('a file outside the map is not shown as the file before it', () => {
    const s = send(start(), ev('claude-aaaa', 'edit', 1, 10, 'src/a.rs'), ev('claude-aaaa', 'read', 2));
    expect(agentRows(s.actors, 3, anywhere)[0]).toMatchObject({ doing: 'reading', file: null });
  });

  it('a file that has left the map is not named, though the agent has done nothing since', () => {
    const s = send(start(), ev('claude-aaaa', 'read', 1, 10, 'src/a.rs'));
    expect(agentRows(s.actors, 3, (n) => n === 10)[0]).toMatchObject({ doing: 'reading', file: 'a.rs' });
    expect(agentRows(s.actors, 3, (n) => n !== 10)[0]).toMatchObject({ doing: 'reading', file: null });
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
    const { session } = live();
    const store = createStore({ ...start(), model: { index: new Map([[10, 0]]) } as unknown as CsState['model'] });
    installStore(store);
    store.dispatch({ type: 'server', event: { type: 'presence', ...ev('claude-aaaa', 'edit', now, 10, 'src/a.rs') }, nowMs: now });
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    act(() => root.render(<Agents session={session} />));
    expect(box.textContent).toContain('claude-aaaa');
    expect(box.textContent).toContain('editing a.rs');
    const row = () => box.querySelector<HTMLButtonElement>('button.cs-agent')!;
    act(() => row().click());
    expect(store.getState().follow).toBe(901);
    expect(row().getAttribute('aria-pressed')).toBe('true');
    act(() => row().click());
    expect(store.getState().follow).toBeNull();
    session.dispose();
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

  it('draws those files, and only those, at a zoom that folds the rest', () => {
    const cam = new THREE.PerspectiveCamera();
    cam.position.z = 1e6;
    const weights = (s: CsState) => {
      const pipe = new FramePipeline(() => undefined);
      pipe.setModel(s.model!);
      const frame = new FrameState();
      for (let i = 0; i < 400; i++) frame.update(s, pipe.buffers, cam, 1000, 0.016, new THREE.Vector3());
      return [10, 11].map((id) => frame.weight[s.model!.index.get(id)!]);
    };
    const s = { ...reduce(start(), { type: 'snapshot', snapshot: smallSnapshot() }), view: 'graph' as const };
    expect(weights(s)).toEqual([0, 0]);
    expect(weights(send(s, ev('claude-aaaa', 'read', Date.now(), 10)))).toEqual([1, 0]);
  });

  it('asks the server to stream files while an agent is there', async () => {
    vi.useFakeTimers();
    const l = live('?view=graph');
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
  const screen = { w: 1600, h: 1000 };
  const left = { left: 14, top: 284, right: 284, bottom: 760 };
  const right = { left: 1286, top: 360, right: 1586, bottom: 880 };
  const search = { left: 480, top: 14, right: 1120, bottom: 54 };
  const panels = [left, right, search];
  const tag = (x: number, y: number, w = 240, h = 20): TagBox => ({ x, y, w, h });
  /** Where a tag is drawn, given where its node is. */
  const drawn = (b: TagBox, at: { dx: number; dy: number }) => {
    const bottom = b.y - TAG_LIFT + at.dy;
    return { left: b.x + at.dx - b.w / 2, right: b.x + at.dx + b.w / 2, top: bottom - b.h, bottom };
  };
  const apart = (a: ReturnType<typeof drawn>, b: ReturnType<typeof drawn>) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;

  it('are stacked upwards until none overlaps another', () => {
    const boxes = [0, 1, 2, 3].map((i) => tag(700 + i * 5, 500, 80));
    boxes.push(tag(1100, 500, 80));
    const at = placeTags(boxes, { panels: [] }, screen);
    expect(at[4]).toEqual({ dx: 0, dy: 0 });
    const rects = boxes.map((b, i) => drawn(b, at[i]!));
    for (let i = 0; i < rects.length; i++) for (let j = 0; j < i; j++) expect(apart(rects[i], rects[j])).toBe(true);
    expect(Math.max(...at.map((p) => p!.dy))).toBeLessThanOrEqual(0);
  });

  it('move sideways off a panel, and keep clear of each other there', () => {
    const boxes = [tag(357, 680), tag(360, 676), tag(1250, 600), tag(1590, 200)];
    const at = placeTags(boxes, { panels }, screen);
    const rects = boxes.map((b, i) => drawn(b, at[i]!));
    for (const r of rects) {
      for (const p of panels) expect(apart(r, p)).toBe(true);
      expect(r.left).toBeGreaterThanOrEqual(0);
      expect(r.right).toBeLessThanOrEqual(screen.w);
    }
    expect(apart(rects[0], rects[1])).toBe(true);
  });

  it('are hidden when their node is behind a panel or off the screen, or no room is near', () => {
    const boxes = [tag(100, 500), tag(700, 1020), tag(-5, 100)];
    expect(placeTags(boxes, { panels }, screen)).toEqual([null, null, null]);
    expect(placeTags([tag(700, 500)], { panels, firm: [{ left: 0, top: 0, right: 1600, bottom: 1000 }] }, screen)).toEqual([null]);
  });

  it('go under the node when a panel is right above it', () => {
    const [at] = placeTags([tag(800, 100)], { panels }, screen);
    expect(drawn(tag(800, 100), at!).top).toBeGreaterThan(100 + 20);
  });

  it('go between the labels, and over a lesser one only when there is no other place', () => {
    const t = tag(700, 500, 100);
    const label = { left: 640, top: 440, right: 760, bottom: 468 };
    const [at] = placeTags([t], { panels: [], labels: [label] }, screen);
    expect(apart(drawn(t, at!), label)).toBe(true);
    const everywhere = { left: 0, top: 0, right: 1600, bottom: 1000 };
    expect(placeTags([t], { panels: [], firm: [label], labels: [label, everywhere] }, screen)[0]).not.toBeNull();
    expect(apart(drawn(t, placeTags([t], { panels: [], firm: [label], labels: [label, everywhere] }, screen)[0]!), label)).toBe(true);
  });

  it('stay where they are for a small gain, and come back for a large one', () => {
    const t = tag(700, 500, 100);
    expect(placeTags([{ ...t, last: { dx: 0, dy: -30 } }], { panels: [] }, screen)[0]).toEqual({ dx: 0, dy: -30 });
    expect(placeTags([{ ...t, last: { dx: 0, dy: -90 } }], { panels: [] }, screen)[0]).toEqual({ dx: 0, dy: 0 });
  });
});

describe('panels that say who is somewhere', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('drop an agent that has gone silent though nothing else happens', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const l = live();
    await l.landSnapshot(estate([['a/x.rs', 10], ['b/y.rs', 5]]));
    l.events().open();
    l.session.store.dispatch({ type: 'place', path: 'a', fly: false });
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    await act(async () => root.render(<><Repos /><PlacePanel /></>));
    await act(async () => l.events().message({ type: 'presence', ...ev('claude-aaaa', 'edit', Date.now(), 100, 'a/x.rs') }));
    expect(box.querySelectorAll('.cs-here')).toHaveLength(1);
    expect(box.textContent).toContain('Agents and people here');
    await act(async () => vi.advanceTimersByTime(10 * 60_000 + 5000));
    expect(box.querySelectorAll('.cs-here')).toHaveLength(0);
    expect(box.textContent).not.toContain('Agents and people here');
    await act(async () => root.unmount());
    l.session.dispose();
  });
});
