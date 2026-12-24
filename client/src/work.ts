/** What an agent did: the server's record of one agent, as rows for the list and a path for the map. */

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
  /** In the order the agent came to them. `node` may have left the graph since. */
  files: { path: string; node: number }[];
  /** Oldest first; `file` is an index into `files`. */
  steps: { file: number; ts_ms: number; changed: boolean }[];
  /** Earlier actions the server left out of `steps`. */
  omitted: number;
  /** The server has dropped its oldest events, so there may have been more. */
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

/** One row a file, in the order the agent came to them; up to `until` in a replay. */
export function workRows(w: AgentWork, until: number | null): WorkRow[] {
  const rows = new Map<number, WorkRow>();
  for (const s of w.steps) {
    if (until !== null && s.ts_ms > until) break;
    let row = rows.get(s.file);
    if (!row) rows.set(s.file, (row = { n: rows.size + 1, ...w.files[s.file], times: [], changed: 0, read: 0 }));
    row.times.push({ ts: s.ts_ms, changed: s.changed });
    if (s.changed) row.changed++;
    else row.read++;
  }
  return [...rows.values()];
}

/** The way from file to file as pairs of nodes, oldest first. A way gone twice is drawn once, as its latest. */
export function workPath(w: AgentWork, until: number | null): [number, number][] {
  const legs = new Map<string, [number, number]>();
  let from = -1;
  for (const s of w.steps) {
    if (until !== null && s.ts_ms > until) break;
    const to = w.files[s.file].node;
    if (from >= 0 && from !== to) {
      const key = from < to ? `${from}-${to}` : `${to}-${from}`;
      legs.delete(key);
      legs.set(key, [from, to]);
    }
    from = to;
  }
  return [...legs.values()];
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
