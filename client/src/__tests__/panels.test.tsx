import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileGroups, linkGroups, modelNeighbours } from '../inspect';
import { buildModel } from '../graph';
import { Inspector } from '../ui/Inspector';
import { Legend, unmappedKinds } from '../ui/Legend';
import { edge, node, smallSnapshot } from './fixtures';
import { live, type Live } from './live';

let l: Live;
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  l.session.dispose();
  vi.unstubAllGlobals();
});

const show = (el: ReactElement) => act(async () => root.render(el));
const buttons = () => [...host.querySelectorAll('button')];
const section = (title: string) => [...host.querySelectorAll('.cs-section')].find((s) => s.textContent!.startsWith(title))?.nextElementSibling;
const rows = (title: string) => [...(section(title)?.querySelectorAll('button span:first-child') ?? [])].map((b) => b.textContent);

describe('inspector', () => {
  const span = { start_line: 7, end_line: 9 };
  const snapshot = () => ({ ...smallSnapshot(), nodes: smallSnapshot().nodes.map((n) => (n.id === 101 ? { ...n, span } : n)) });

  it('lists the node route’s callers, callees, imports and container, and each row selects', async () => {
    const neighbours = [
      { id: 100, relation: 'calls', direction: 'in' },
      { id: 110, relation: 'calls', direction: 'out' },
      { id: 110, relation: 'calls', direction: 'out' },
      { id: 11, relation: 'imports_from', direction: 'out' },
      { id: 10, relation: 'defines', direction: 'in' },
      { id: 999, relation: 'calls', direction: 'in' },
    ];
    l = live('?repo=test', (url) => (url.startsWith('/api/graph/node/101?') ? { node: { id: 101 }, neighbours, neighbours_total: 240 } : undefined));
    await l.landSnapshot(snapshot());
    l.session.store.dispatch({ type: 'select', id: 101 });
    await show(<Inspector session={l.session} />);
    expect(l.fetched).toContain('/api/graph/node/101?repo=test');
    expect(rows('Inside')).toEqual(['n10']);
    expect(rows('Callers')).toEqual(['n100']);
    expect(rows('Callees')).toEqual(['n110']);
    expect(rows('Imports')).toEqual(['n11']);
    expect(host.textContent).toContain('234 further links are not listed');
    const cue = l.session.store.getState().cameraCue.n;
    await act(async () => (section('Callers')!.querySelector('button') as HTMLButtonElement).click());
    expect(l.session.store.getState().selection).toBe(100);
    expect(l.session.store.getState().cameraCue).toEqual({ kind: 'focus', n: cue + 1 });
  });

  it('uses the loaded graph when the route fails', async () => {
    l = live();
    await l.landSnapshot(snapshot());
    l.session.store.dispatch({ type: 'select', id: 101 });
    await show(<Inspector session={l.session} />);
    expect(rows('Callers')).toEqual(['n100']);
    expect(rows('Callees')).toEqual(['n110']);
  });

  it('copies path:line, and says when it could not', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    l = live();
    await l.landSnapshot(snapshot());
    l.session.store.dispatch({ type: 'select', id: 101 });
    await show(<Inspector session={l.session} />);
    const copy = () => buttons().find((b) => b.textContent!.startsWith('cop'))!;
    await act(async () => copy().click());
    expect(writeText).toHaveBeenCalledWith('src/f10.rs:7');
    expect(copy().textContent).toBe('copied');
    vi.stubGlobal('navigator', {});
    await act(async () => copy().click());
    expect(copy().textContent).toBe('copy failed');
  });

  it('reads direction off the edges', () => {
    l = live();
    const m = buildModel({ ...smallSnapshot(), nodes: [...smallSnapshot().nodes, node(102, 'l2', 10, { importance: 0.9 })], edges: [edge(100, 101), edge(102, 101), edge(101, 110)] });
    expect(linkGroups(m, 101, modelNeighbours(m, 101))).toEqual([
      { title: 'Inside', ids: [10] },
      { title: 'Callers', ids: [102, 100] },
      { title: 'Callees', ids: [110] },
    ]);
  });
  it('gives a file its files, both ways, and what it takes from outside', () => {
    l = live();
    const outside = (id: number, label: string) => node(id, 'l2', 0, { kind: 'external', path: null, label });
    const m = buildModel({ ...smallSnapshot(), nodes: [...smallSnapshot().nodes, outside(120, 'serde'), outside(121, 'super')], edges: [edge(10, 11, 'imports'), edge(10, 120, 'imports'), edge(10, 121, 'imports'), edge(110, 100)] });
    expect(fileGroups(m, m.index.get(10)!)).toEqual([
      { title: 'Depends on', ids: [11] },
      { title: 'Used by', ids: [11] },
      { title: 'From outside', ids: [120] },
    ]);
  });
});

describe('legend', () => {
  const coverage = { indexed: 2, unsupported: 11, by_extension: { '.png2': 5, '.gd': 3, '.nix': 1, '.a': 1, '.b': 1, '.c2': 1, '.d': 1 } };

  it('puts code ahead of other files that were not mapped', () => {
    l = live();
    expect(unmappedKinds(coverage).slice(0, 4)).toEqual([['.gd', 3], ['.nix', 1], ['.png2', 5], ['.a', 1]]);
  });

  it('says what was not mapped, and names communities', async () => {
    l = live('', (url) => (url.startsWith('/api/health') ? { coverage } : undefined));
    await l.landSnapshot(smallSnapshot());
    l.session.store.dispatch({ type: 'colour_by', by: 'community' });
    await show(<Legend />);
    expect(host.textContent).toContain('11 files not mapped: .gd 3, .nix 1, .png2 5, .a 1, .b 1 and 2 more kinds');
    const swatch = host.querySelector('.cs-swatch') as HTMLButtonElement;
    expect(swatch.textContent).toBe('src3#1');
    await act(async () => swatch.click());
    expect(l.session.store.getState().filter.community).toBe(1);
    expect(host.querySelector('.cs-isolated')?.textContent).toBe('only src #1');
  });

  it('counts the configuration files the server does not list', async () => {
    const counted = { indexed: 2, unsupported: 0, by_extension: {}, configuration: 3 };
    l = live('', (url) => (url.startsWith('/api/health') ? { coverage: counted } : undefined));
    await l.landSnapshot(smallSnapshot());
    await show(<Legend />);
    expect(host.textContent).toContain('3 configuration files not listed');
    expect(host.textContent).not.toContain('not mapped');
  });

  it('says nothing when everything is mapped or the server does not know', async () => {
    l = live('', (url) => (url.startsWith('/api/health') ? {} : undefined));
    await l.landSnapshot(smallSnapshot());
    await show(<Legend />);
    expect(host.textContent).not.toContain('not mapped');
    expect(host.textContent).not.toContain('not listed');
  });
});
