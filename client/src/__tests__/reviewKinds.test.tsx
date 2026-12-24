/** Kind and number, wherever an actor is named. */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatch, initialState, reduce } from '../store';
import { Captions } from '../ui/Captions';
import { Hud } from '../ui/Hud';
import { Timeline } from '../ui/Timeline';
import { live } from './live';

const person = (actor: number, ts_ms: number, extra: Record<string, unknown> = {}) => ({ actor, actor_label: `p${actor}`, actor_kind: 'human', kind: 'focus' as const, node_ids: [], paths: [], text: null, ts_ms, ...extra });
const event = (e: unknown) => ({ type: 'server' as const, event: e as never, nowMs: Date.now() });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('kind and number', () => {
  it('takes a new number from the list even when the page has heard something newer', () => {
    let s = reduce(initialState({ demo: false, server: 'x' }), event({ type: 'presence', ...person(1, 2000) }));
    s = reduce(s, event({ type: 'people', people: [person(1, 1000, { actor_number: 2 })] }));
    expect(s.actors[1].number).toBe(2);
  });

  it('shows the kind on captions, the floor and the timeline', () => {
    const l = live();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    act(() => {
      dispatch(event({ type: 'presence', ...person(1, Date.now()) }));
      dispatch(event({ type: 'caption', actor: 1, text: 'hi', partial: false, ts_ms: Date.now() }));
      dispatch(event({ type: 'floor', state: 'held', holder: 1, queue: [] }));
    });
    const box = document.body.appendChild(document.createElement('div'));
    const root = createRoot(box);
    act(() =>
      root.render(
        <>
          <Captions />
          <Timeline />
          <Hud session={l.session} />
        </>,
      ),
    );
    expect(box.querySelector('.cs-speaker .cs-who.cs-is-person')).not.toBeNull();
    expect(box.querySelector('.cs-mark.cs-is-person')).not.toBeNull();
    expect(box.querySelector('.cs-mark.cs-is-agent')).toBeNull();
    expect(box.querySelector('dd .cs-who.cs-is-person')).not.toBeNull();
    // The clock has the form the panels have, whatever the browser's language.
    const evening = new Date(2026, 11, 24, 20, 6, 15).getTime();
    vi.useFakeTimers({ now: evening + 60_000 });
    act(() => l.session.store.dispatch({ type: 'timeline', patch: { mode: 'paused', t: evening } }));
    expect(box.querySelector('.cs-clock')!.textContent).toBe('20:06:15');
    vi.useRealTimers();
    act(() => root.unmount());
    box.remove();
  });
});
