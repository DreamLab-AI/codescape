import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Legend, unmappedKinds } from '../ui/Legend';
import { smallSnapshot } from './fixtures';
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

describe('legend', () => {
  const coverage = { indexed: 2, unsupported: 11, by_extension: { '.png2': 5, '.gd': 3, '.nix': 1, '.a': 1, '.b': 1, '.c2': 1, '.d': 1 } };

  it('puts code ahead of other files that were not mapped', () => {
    l = live();
    expect(unmappedKinds(coverage).slice(0, 4)).toEqual([['.gd', 3], ['.nix', 1], ['.png2', 5], ['.a', 1]]);
  });

  it('says what was not mapped, and names communities', async () => {
    l = live('', (url) => (url.startsWith('/api/health') ? { coverage } : undefined));
    await l.landSnapshot(smallSnapshot());
    await show(<Legend />);
    expect(host.textContent).toContain('11 files not mapped: .gd 3, .nix 1, .png2 5, .a 1, .b 1 and 2 more kinds');
    const swatch = host.querySelector('.cs-swatch') as HTMLButtonElement;
    expect(swatch.textContent).toBe('src3#1');
    await act(async () => swatch.click());
    expect(l.session.store.getState().filter.community).toBe(1);
    expect(host.querySelector('.cs-isolated')?.textContent).toBe('only src #1');
  });

  it('says nothing when everything is mapped or the server does not know', async () => {
    l = live('', (url) => (url.startsWith('/api/health') ? {} : undefined));
    await l.landSnapshot(smallSnapshot());
    await show(<Legend />);
    expect(host.textContent).not.toContain('not mapped');
  });
});
