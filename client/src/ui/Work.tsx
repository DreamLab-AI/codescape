/**
 * What one agent did: its files in the order it came to them, how often it read and
 * changed each and when. A row leads to its place; its number is drawn there too.
 */
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { familyId, shortName } from '../agents';
import type { Session } from '../session';
import { dispatch, useCs, type Actor } from '../store';
import { clock, howMuch, howOften, when, useWorkShown, type WorkRow } from '../work';
import { useNow } from './useNow';
import { Who } from './Who';

/** While the agent works the list is asked for again this often at most. */
const AGAIN_MS = 1000;
/** Times written out under the chosen file. */
const TIMES = 30;

/** Marks the file on the map while its row is pointed at or walked over. */
const point = (node: number | null) => dispatch({ type: 'hover', id: node });

const Row = memo(function Row({ row, here, tab, known, day, go }: { row: WorkRow; here: boolean; tab: boolean; known: boolean; day: string; go: (row: WorkRow) => void }) {
  const cut = row.path.lastIndexOf('/') + 1;
  const now = Date.parse(day);
  const last = row.times[row.times.length - 1];
  return (
    <li>
      <button className={`cs-step${here ? ' cs-on' : ''}`} aria-current={here || undefined} aria-disabled={!known || undefined} tabIndex={tab ? 0 : -1} title={row.path} onClick={() => known && go(row)} onPointerEnter={() => point(row.node)} onPointerLeave={() => point(null)} onFocus={() => point(row.node)} onBlur={() => point(null)}>
        <span className="cs-num">{row.n}</span>
        <span className="cs-step-name">
          <bdi>{row.path.slice(cut)}</bdi>
        </span>
        <span className={row.changed ? 'cs-accent' : 'cs-dim'}>{howOften(row)}</span>
        <span className="cs-step-dir cs-dim">
          <bdi>{known ? row.path.slice(0, cut) || 'at the root' : 'no longer on the map'}</bdi>
        </span>
        <span className="cs-step-when cs-dim">{when(row.times[0].ts, last.ts, now)}</span>
      </button>
      {here && (
        <div className="cs-step-times cs-dim">
          {row.times.length > TIMES && `the last ${TIMES}: `}
          {row.times
            .slice(-TIMES)
            .map((t) => `${t.changed ? 'changed' : 'read'} ${clock(t.ts, now, true)}`)
            .join(' · ')}
          {row.changed > 0 && <div>“Changed” is changed or tried to change: a failed edit is reported like any other.</div>}
        </div>
      )}
    </li>
  );
});

function Panel({ session, id }: { session: Session; id: number }) {
  const data = useCs((s) => (s.work?.actor === id ? s.work.data : null));
  const error = useCs((s) => s.work?.error ?? null);
  const actors = useCs((s) => s.actors);
  const model = useCs((s) => s.model);
  const selection = useCs((s) => s.selection);
  const follow = useCs((s) => s.follow);
  const until = useCs((s) => (s.timeline.mode === 'live' ? null : s.timeline.t));
  const online = useCs((s) => s.events.status === 'open');
  const heard = useCs((s) => s.actors[id]?.lastSeenMs ?? 0);
  const now = useNow(5000);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const [at, setAt] = useState(0);

  // At once when opened and on coming back, then at most every second while it works.
  const asked = useRef(-Infinity);
  useEffect(() => {
    const timer = setTimeout(
      () => {
        asked.current = Date.now();
        session.api.agentWork(id).then(
          (work) => dispatch({ type: 'work_data', actor: id, data: work }),
          (e: unknown) => dispatch({ type: 'work_data', actor: id, error: String(e instanceof Error ? e.message : e) }),
        );
      },
      Math.max(0, asked.current + AGAIN_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [session, id, heard, online]);

  // Whoever opened it with a press goes on from here, and goes back there; typing is left alone.
  useEffect(() => {
    const before = document.activeElement;
    if (before instanceof HTMLInputElement) return;
    const panel = box.current;
    panel?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected && (panel?.contains(document.activeElement) || document.activeElement === document.body)) before.focus();
    };
  }, [id]);

  const { rows, whole, from, to } = useWorkShown();
  const file = useMemo(() => {
    const i = selection === null ? undefined : model?.index.get(selection);
    if (i === undefined) return null;
    return model!.ids[model!.tier[i] === 2 ? model!.parent[i] : i] ?? null;
  }, [selection, model]);
  const here = rows.findIndex((r) => r.node === file);
  const atEnd = useCs((s) => s.work?.at == null);
  /** A key or a choice moved the list last: the scrolling that causes is not the reader's. */
  const led = useRef(false);
  const total = rows.length;
  // A long history opens at its end and stays there while the agent works, until it is moved.
  useEffect(() => {
    if (!whole && atEnd) list.current?.lastElementChild?.scrollIntoView?.({ block: 'end' });
  }, [whole, total, atEnd]);
  // The map moves along with the list. On a phone it is the sheet that scrolls, so listen above both.
  useEffect(() => {
    if (whole) return;
    let frame = 0;
    const look = (scroller: Element) => {
      const items = list.current?.children;
      if (led.current || !items?.length) return;
      const box = scroller.getBoundingClientRect();
      const head = list.current!.parentElement!.querySelector('.cs-work-head')!.getBoundingClientRect();
      /** The first row that ends below `y`. */
      const rowBelow = (y: number) => {
        let [lo, hi] = [0, items.length - 1];
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (items[mid].getBoundingClientRect().bottom > y) hi = mid;
          else lo = mid + 1;
        }
        return lo;
      };
      const top = Math.max(box.top, head.bottom);
      const end = items[items.length - 1].getBoundingClientRect().top < box.bottom;
      dispatch({ type: 'work_at', at: end ? null : rowBelow((top + box.bottom) / 2) });
    };
    const scrolled = (e: Event) => {
      const scroller = e.target;
      if (!(scroller instanceof Element) || !scroller.contains(list.current)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => look(scroller));
    };
    const byHand = () => (led.current = false);
    const hands = ['wheel', 'touchmove', 'pointerdown'];
    for (const name of hands) document.addEventListener(name, byHand, { capture: true, passive: true });
    document.addEventListener('scroll', scrolled, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('scroll', scrolled, true);
      for (const name of hands) document.removeEventListener(name, byHand, true);
    };
  }, [whole]);
  useEffect(() => () => point(null), []);
  useEffect(() => {
    if (here < 0) return;
    setAt(here);
    led.current = true;
    dispatch({ type: 'work_at', at: here });
    list.current?.children[here]?.scrollIntoView?.({ block: 'nearest' });
  }, [here]);
  const go = useMemo(() => (row: WorkRow) => dispatch({ type: 'select', id: row.node, fly: true }), []);

  const actor: Pick<Actor, 'id' | 'label' | 'kind' | 'number'> | null = actors[id] ?? (data && { id, label: data.label, kind: 'agent', number: undefined });
  const close = () => dispatch({ type: 'work', actor: null });
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Only this: elsewhere Escape lets go of the selection.
      e.stopPropagation();
      close();
      return;
    }
    if (!list.current?.contains(e.target as Node)) {
      led.current = false;
      return;
    }
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, PageDown: at + 10, PageUp: at - 10, Home: 0, End: rows.length - 1 }[e.key];
    if (to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const next = Math.min(rows.length - 1, Math.max(0, to));
    setAt(next);
    led.current = true;
    dispatch({ type: 'work_at', at: next === rows.length - 1 ? null : next });
    list.current.children[next]?.querySelector('button')?.focus();
  };
  const day = new Date(now).toDateString();
  const colour = actors[id] ? familyId(actors[id], actors) : (data?.parent_id ?? id);
  const counted = until === null && data ? data : { changed: rows.filter((r) => r.changed).length, read: rows.filter((r) => !r.changed).length };
  return (
    <div className="cs-panel cs-work" role="region" aria-label="What an agent did" ref={box} tabIndex={-1} onKeyDown={keys}>
      <div className="cs-work-head">
        <div className="cs-section">
          What it did
          {rows.length > 0 && (
            <button className="cs-link" onClick={() => dispatch({ type: 'camera', kind: 'work' })}>
              show the whole path
            </button>
          )}
          <button className="cs-x" aria-label="Close what the agent did" onClick={close}>
            ×
          </button>
        </div>
        {actor && (
          <div className="cs-insp-label">
            <Who actor={actor} colour={colour} />
          </div>
        )}
        {!whole && (
          <div className="cs-dim cs-small cs-window">
            on the map: files {from + 1} to {to} of {total}
          </div>
        )}
      </div>
      {error && !data && (
        <div className="cs-small cs-warn" role="status">
          The server did not say what it did: {error}
        </div>
      )}
      {!data && !error && <div className="cs-dim cs-small">Asking the server…</div>}
      {data && (
        <>
          <div className="cs-dim cs-small">
            {howMuch(counted)}
            {until === null
              ? ` · ${when(data.from_ms, data.to_ms, now)} · ${data.here ? 'here now' : 'gone'}`
              : ` · until ${clock(until, now, true)}`}
          </div>
          <div className="cs-row cs-wrap">
            {data.here && actors[id] && (
              <button className="cs-link" aria-pressed={follow === id} onClick={() => dispatch({ type: 'follow', actor: follow === id ? null : id })}>
                {follow === id ? 'stop following' : 'follow'}
              </button>
            )}
            {data.parent_id !== undefined && (
              <button className="cs-link" onClick={() => dispatch({ type: 'work', actor: data.parent_id! })}>
                its session
              </button>
            )}
          </div>
          {!whole && <div className="cs-dim cs-small">Lines join the files in the order it first came to them. Scroll, or use the arrow keys, to move along.</div>}
          <ol ref={list} className="cs-steps" aria-label="Files, in the order it came to them">
            {rows.map((r, k) => (
              <Row key={r.path} row={r} here={k === here} tab={k === Math.min(at, rows.length - 1)} known={model?.index.has(r.node) ?? false} day={day} go={go} />
            ))}
          </ol>
          {until === null && data.unmapped > 0 && (
            <div className="cs-dim cs-small">
              {data.unmapped} {data.unmapped === 1 ? 'action' : 'actions'} on files that were not on the map: new, hidden or outside it.
            </div>
          )}
          {data.omitted > 0 && <div className="cs-dim cs-small">{data.omitted.toLocaleString('en-GB')} earlier actions are not listed.</div>}
          {data.cut && <div className="cs-dim cs-small">The server has dropped its oldest events; there may have been more.</div>}
          {data.subagents.length > 0 && (
            <>
              <div className="cs-section">Its subagents ({data.subagents.length})</div>
              <ul className="cs-links">
                {data.subagents.map((a) => (
                  <li key={a.id}>
                    <button onClick={() => dispatch({ type: 'work', actor: a.id })}>
                      <span>{shortName(a.label)}</span>
                      <span className="cs-dim">
                        <bdi>{howMuch(a)}</bdi>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function Work({ session }: { session: Session }) {
  const id = useCs((s) => s.work?.actor ?? null);
  // A new panel for another agent: nothing of the last one stays.
  return id === null ? null : <Panel key={id} session={session} id={id} />;
}
