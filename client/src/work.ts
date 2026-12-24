/** What an agent did: the server's record of one agent, as rows for the list and a path for the map. */
import { useMemo } from 'react';
import { useCs } from './store';

/** An agent the server has recorded since it started, and how many files it touched. */
export interface AgentRecord {
  id: number;
  label: string;
  /** A subagent's session. */
  parent?: string;
  here: boolean;
  from_ms: number;
  to_ms: number;
  /** Files it changed. */
  changed: number;
  /** Files it read and did not change. */
  read: number;
}

/** `GET /api/agents/{id}`. */
export interface AgentWork extends AgentRecord {
  /** Those on the map when the server answered, in the order the agent came to them. */
  files: { path: string; node: number }[];
  /** How many others it touched that are no longer on the map: the server names none of them. */
  gone: number;
  /** Oldest first; `file` is an index into `files`, null for one that is no longer on the map. */
  steps: { file: number | null; ts_ms: number; changed: boolean }[];
  /** Earlier actions the server left out of `steps`. */
  omitted: number;
  /** Files left out of `files` with them. */
  unlisted: number;
  /** The server no longer has its oldest actions, and does not count them. */
  cut: boolean;
  /** Actions on files that were not on the map. */
  unmapped: number;
  parent_id?: number;
  subagents: AgentRecord[];
}

/** One file in the list. */
export interface WorkRow {
  /** Its number, in the list and on the map. */
  n: number;
  path: string;
  node: number;
  times: { ts: number; changed: boolean }[];
  changed: number;
  read: number;
}

/**
 * The record as it may be shown now: a file that has left the map since the server
 * answered goes unnamed like the others, also at a moment of the past when it was there.
 */
export function onMap(w: AgentWork, has: (node: number) => boolean): AgentWork {
  const away = new Set(w.files.flatMap((f, k) => (has(f.node) ? [] : [k])));
  if (!away.size) return w;
  return { ...w, gone: w.gone + away.size, steps: w.steps.map((s) => (s.file !== null && away.has(s.file) ? { ...s, file: null } : s)) };
}

/** One row a file, in the order the agent came to them; up to `until` in a replay. */
export function workRows(w: AgentWork, until: number | null): WorkRow[] {
  const rows = new Map<number, WorkRow>();
  for (const s of w.steps) {
    if (until !== null && s.ts_ms > until) break;
    if (s.file === null) continue;
    let row = rows.get(s.file);
    if (!row) rows.set(s.file, (row = { n: rows.size + 1, ...w.files[s.file], times: [], changed: 0, read: 0 }));
    row.times.push({ ts: s.ts_ms, changed: s.changed });
    if (s.changed) row.changed++;
    else row.read++;
  }
  return [...rows.values()];
}

/** The way from file to file as pairs of nodes, oldest first. A way gone twice is drawn once, as its latest; one over a file that has left the map is broken there. */
export function workPath(w: AgentWork, until: number | null): [number, number][] {
  const legs = new Map<string, [number, number]>();
  let from = -1;
  for (const s of w.steps) {
    if (until !== null && s.ts_ms > until) break;
    const to = s.file === null ? -1 : w.files[s.file].node;
    if (from >= 0 && to >= 0 && from !== to) {
      const key = from < to ? `${from}-${to}` : `${to}-${from}`;
      legs.delete(key);
      legs.set(key, [from, to]);
    }
    from = to;
  }
  return [...legs.values()];
}

/** A history of no more files and ways than this is drawn whole. */
const SHORT = { files: 20, ways: 24 };
/** Of a longer one, this many files at a time are joined and numbered. */
export const WINDOW = 16;

/** The part of a history that is joined and numbered on the map: rows `from` up to, not including, `to`. */
export interface WorkWindow {
  whole: boolean;
  from: number;
  to: number;
  /** Pairs of nodes, oldest first. */
  legs: [number, number][];
}

/**
 * A short history is drawn as it was gone, with every way back. A long one would be a
 * tangle: of that, the files round row `at` (the last ones when null) are joined in the
 * order of the list, so that the numbers lead from one to the next.
 */
export function workWindow(rows: readonly WorkRow[], path: [number, number][], at: number | null): WorkWindow {
  const n = rows.length;
  if (n <= SHORT.files && path.length <= SHORT.ways) return { whole: true, from: 0, to: n, legs: path };
  const size = Math.min(WINDOW, n);
  const from = at === null ? n - size : Math.min(n - size, Math.max(0, at - (size >> 1)));
  const legs: [number, number][] = [];
  for (let k = from + 1; k < from + size; k++) legs.push([rows[k - 1].node, rows[k].node]);
  return { whole: false, from, to: from + size, legs };
}

/** What the list and the map show of the chosen agent's work at this moment: its files, and which of them are joined. */
export function useWorkShown(): { data: AgentWork | null; rows: WorkRow[] } & WorkWindow {
  const sent = useCs((s) => s.work?.data ?? null);
  const model = useCs((s) => s.model);
  const data = useMemo(() => sent && (model ? onMap(sent, (n) => model.index.has(n)) : sent), [sent, model]);
  const at = useCs((s) => s.work?.at ?? null);
  const until = useCs((s) => (s.timeline.mode === 'live' ? null : s.timeline.t));
  const rows = useMemo(() => (data ? workRows(data, until) : []), [data, until]);
  const path = useMemo(() => (data ? workPath(data, until) : []), [data, until]);
  return useMemo(() => ({ data, rows, ...workWindow(rows, path, at) }), [data, rows, path, at]);
}

/** `changed 3 files, read 4 others`. */
export function howMuch(a: { changed: number; read: number }): string {
  const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
  if (!a.changed) return a.read ? `read ${files(a.read)}` : 'no files on this map';
  return `changed ${files(a.changed)}${a.read ? `, read ${a.read} ${a.read === 1 ? 'other' : 'others'}` : ''}`;
}

const times = (n: number) => (n === 1 ? '' : ` ${n}×`);

/** `changed 2×, read`. */
export function howOften(r: { changed: number; read: number }): string {
  return [r.changed ? `changed${times(r.changed)}` : '', r.read ? `read${times(r.read)}` : ''].filter(Boolean).join(', ');
}

/** The time of day, with the date when it is not today's. */
export function clock(ts: number, now: number, seconds = false): string {
  const d = new Date(ts);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

/** `14:02`, or `14:02 to 14:31`. */
export function when(from: number, to: number, now: number): string {
  const [a, b] = [clock(from, now), clock(to, now)];
  return a === b ? a : `${a} to ${b}`;
}
