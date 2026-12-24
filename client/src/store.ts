/**
 * Application state: one immutable object, a pure reducer, and a tiny
 * external store read through `useSyncExternalStore`. Per-frame data
 * (positions, heat) never goes through here; it lives in the shared buffers.
 */
import { placeOf } from './presence';
import { useSyncExternalStore } from 'react';
import { describeCommand, viewCommandOf } from './commands';
import { updateModel, buildModel, type GraphModel } from './graph';
import type { Coverage, Estate } from './net/api';
import {
  captionOf,
  deltaOf,
  floorOf,
  presenceOf,
  queryOf,
  type CaptionEvent,
  type FloorState,
  type HelloEvent,
  type Lang,
  type PresenceEvent,
  type QueryResult,
  type ServerEvent,
  type Tier,
} from './protocol';
import type { AgentWork } from './work';

export type ConnStatus = 'idle' | 'connecting' | 'open' | 'closed' | 'error';

export interface Connection {
  status: ConnStatus;
  url: string;
  detail?: string;
  attempts: number;
}

export interface Actor {
  id: number;
  label: string;
  /** The server's, for one of several people whose names read alike. */
  number?: number;
  kind: string;
  /** Wire id of the node the actor last touched or focused. */
  focus: number | null;
  lastSeenMs: number;
  /** For an agent: what it is doing, its session, and the file that is about. */
  agent?: { action: string; parent?: string; file: string | null; /** The node of `file`. */ node: number | null };
}

/** Whether the server takes agent activity, and when some last arrived. */
export interface Feed {
  on: boolean;
  lastMs: number | null;
}

export interface Filter {
  /** Visible languages; empty = all. */
  langs: Lang[];
  /** Isolated community, or null for all. */
  community: number | null;
  hideTests: boolean;
  /** Hide vendored, minified and generated files. */
  hideForeign: boolean;
  /** Top-level directories (repositories in an estate scene) hidden from the scene. */
  hiddenRoots: string[];
}

export type TimelineMode = 'live' | 'paused' | 'replay';

export interface Timeline {
  mode: TimelineMode;
  /** Playhead (unix ms) when not live. */
  t: number | null;
  /** Replay speed multiplier. */
  speed: number;
}

export interface Hud {
  fps: number;
  lastSeq: number;
  /** Frames behind: waiting in the decoder, or reported by the server in the last few seconds. */
  lag: number;
  unknownRecords: number;
  settled: boolean;
  progress: { phase: string; done: number; total: number | null } | null;
}

export interface Highlight {
  command: string;
  ids: number[];
  path: number[];
  edgePairs: [number, number][];
}

/** `map`: folders as discs, the same every time. `graph`: the live force layout. */
export type ViewMode = 'map' | 'graph';
export type ColourBy = 'language' | 'community';

export interface CsState {
  view: ViewMode;
  colourBy: ColourBy;
  /** Repositories, the dependencies between them and foreign files; null until (or unless) the server says. */
  estate: Estate | null;
  /** The selected folder's path (map view), or null. Never set together with `selection`. */
  place: string | null;
  demo: boolean;
  server: string;
  events: Connection;
  positions: Connection;
  hello: HelloEvent | null;
  model: GraphModel | null;
  modelVersion: number;
  snapshotError: string | null;
  /** Files the graph holds and leaves out, once the server has said. */
  coverage: Coverage | null;
  /** Why live updates are refused (the feed is for another repository), or null. */
  fault: string | null;
  /** Selected wire id (focus), null for none. */
  selection: number | null;
  hover: number | null;
  history: number[];
  /** k for the focus neighbourhood. */
  focusHops: number;
  highlight: Highlight | null;
  filter: Filter;
  tierMode: 'auto' | Tier;
  currentTier: Tier;
  actors: Record<number, Actor>;
  /** Null until a server says (an older one never does). */
  feed: Feed | null;
  /** This browser's name. Others may have the same: `me` is who we are. */
  self: string;
  /** This browser's actor id, once the server has said. */
  me: number | null;
  /** Actor ids of the people connected, this browser's among them. */
  people: number[];
  presence: PresenceEvent[];
  captions: Record<number, CaptionEvent>;
  floor: FloorState;
  timeline: Timeline;
  /** Node wire id → unix ms it first appeared in a delta this session (timeline topology). */
  addedAt: Record<number, number>;
  query: QueryResult | null;
  /** What the user typed or said to get `query`. */
  asked: string;
  follow: number | null;
  /** The agent whose work is shown, the server's record of it once it has come, and the row of the list that the map is at (null: the last). */
  work: { actor: number; data: AgentWork | null; error: string | null; at: number | null } | null;
  /** The list of agents that have gone is open. */
  earlier: boolean;
  hud: Hud;
  /** The server's last `lag` report. */
  serverLag: { behind: number; atMs: number } | null;
  errors: { ts: number; message: string }[];
  /** Incremented to ask the camera to fly to the selection / overview. */
  cameraCue: { kind: 'focus' | 'overview' | 'zoom_in' | 'zoom_out' | 'work'; n: number };
}

export const PRESENCE_CAP = 4000;
export const ERROR_CAP = 20;

export function initialState(opts: { demo: boolean; server: string; self?: string; view?: ViewMode }): CsState {
  const conn = (url: string): Connection => ({ status: 'idle', url, attempts: 0 });
  const view = opts.view ?? 'map';
  return {
    view,
    colourBy: view === 'map' ? 'language' : 'community',
    estate: null,
    place: null,
    demo: opts.demo,
    self: opts.self ?? '',
    me: null,
    server: opts.server,
    events: conn(''),
    positions: conn(''),
    hello: null,
    model: null,
    modelVersion: 0,
    snapshotError: null,
    coverage: null,
    fault: null,
    selection: null,
    hover: null,
    history: [],
    focusHops: 2,
    highlight: null,
    filter: { langs: [], community: null, hideTests: false, hideForeign: false, hiddenRoots: [] },
    tierMode: 'auto',
    currentTier: 'l0',
    actors: {},
    feed: null,
    people: [],
    presence: [],
    captions: {},
    floor: { state: 'free' },
    timeline: { mode: 'live', t: null, speed: 4 },
    addedAt: {},
    query: null,
    asked: '',
    follow: null,
    work: null,
    earlier: false,
    hud: { fps: 0, lastSeq: 0, lag: 0, unknownRecords: 0, settled: false, progress: null },
    serverLag: null,
    errors: [],
    cameraCue: { kind: 'overview', n: 0 },
  };
}

export type Action =
  | { type: 'self'; name: string }
  | { type: 'connection'; channel: 'events' | 'positions'; patch: Partial<Connection> }
  | { type: 'snapshot'; snapshot: GraphModel['snapshot'] }
  | { type: 'snapshot_error'; message: string }
  | { type: 'fault'; message: string | null }
  | { type: 'view'; mode: ViewMode }
  | { type: 'colour_by'; by: ColourBy }
  | { type: 'estate'; estate: Estate | null }
  /** Select a folder, or nothing. */
  | { type: 'place'; path: string | null; fly?: boolean }
  | { type: 'coverage'; coverage: Coverage | null }
  /** `asked`: the utterance a `query` event answers, when this page knows it. */
  | { type: 'server'; event: ServerEvent; nowMs: number; asked?: string }
  | { type: 'select'; id: number | null; fly?: boolean }
  | { type: 'hover'; id: number | null }
  | { type: 'back' }
  | { type: 'filter'; patch: Partial<Filter> }
  | { type: 'toggle_hide_tests' }
  | { type: 'tier_mode'; mode: 'auto' | Tier }
  | { type: 'current_tier'; tier: Tier }
  | { type: 'timeline'; patch: Partial<Timeline> }
  | { type: 'hud'; patch: Partial<Hud> }
  | { type: 'follow'; actor: number | null }
  /** Show what an agent did, or nobody's work. */
  | { type: 'work'; actor: number | null }
  | { type: 'work_data'; actor: number; data?: AgentWork; error?: string }
  /** Move along what the agent did, to a row of its list; null is its end. */
  | { type: 'work_at'; at: number | null }
  | { type: 'earlier'; open: boolean }
  | { type: 'clear_query' }
  | { type: 'camera'; kind: CsState['cameraCue']['kind'] }
  | { type: 'error'; message: string; nowMs: number };

function pushError(s: CsState, message: string, ts: number): CsState['errors'] {
  return [...s.errors, { ts, message }].slice(-ERROR_CAP);
}

const sameEvent = (a: PresenceEvent, b: PresenceEvent) =>
  a.actor === b.actor && a.ts_ms === b.ts_ms && a.kind === b.kind && a.agent?.action === b.agent?.action && a.node_ids.join() === b.node_ids.join() && a.paths.join() === b.paths.join();

/** The log with `p` in its place in time: trails, replay and range read it in order. */
function logged(log: readonly PresenceEvent[], p: PresenceEvent): PresenceEvent[] {
  let k = log.length;
  while (k > 0 && log[k - 1].ts_ms > p.ts_ms) k--;
  return [...log.slice(0, k), p, ...log.slice(k)].slice(-PRESENCE_CAP);
}

function recordPresence(s: CsState, p: PresenceEvent): CsState {
  const prev = s.actors[p.actor];
  if (p.agent) {
    // A roster repeats what a reconnecting page already has.
    if (s.presence.some((e) => sameEvent(e, p))) return s;
    if (s.feed) s = { ...s, feed: { ...s.feed, lastMs: Math.max(s.feed.lastMs ?? 0, p.ts_ms) } };
    // Hooks run in the background: an older event may arrive after a newer one.
    if (prev?.label === p.actor_label && p.ts_ms < prev.lastSeenMs) return { ...s, presence: logged(s.presence, p) };
  }
  const place = placeOf(p);
  const touched = place === undefined ? (prev?.focus ?? null) : place;
  const actor: Actor = {
    id: p.actor,
    label: p.actor_label,
    number: p.actor_number,
    kind: p.actor_kind,
    focus: touched,
    lastSeenMs: Math.max(prev?.lastSeenMs ?? 0, p.ts_ms),
  };
  if (p.agent) actor.agent = { action: p.agent.action, parent: p.agent.parent, file: p.paths[0] ?? null, node: p.node_ids[0] ?? null };
  const presence = logged(s.presence, p);
  const next: CsState = { ...s, actors: { ...s.actors, [p.actor]: actor }, presence };
  if (p.kind === 'say' && p.text) {
    next.captions = { ...s.captions, [p.actor]: { actor: p.actor, text: p.text, partial: false, ts_ms: p.ts_ms } };
  }
  if (p.agent?.action === 'left') {
    const { [p.actor]: _gone, ...captions } = next.captions;
    next.captions = captions;
    if (s.follow === p.actor) next.follow = null;
  }
  // Following an actor moves our selection with them.
  if (s.follow === p.actor && touched !== null && touched !== s.selection) {
    next.selection = touched;
    next.place = null;
    next.cameraCue = { kind: 'focus', n: s.cameraCue.n + 1 };
  }
  return next;
}

export function reduce(s: CsState, a: Action): CsState {
  switch (a.type) {
    case 'self':
      return { ...s, self: a.name };
    case 'connection': {
      const cur = s[a.channel];
      return { ...s, [a.channel]: { ...cur, ...a.patch } };
    }
    case 'snapshot': {
      const model = buildModel(a.snapshot);
      const keep = s.selection !== null && model.index.has(s.selection) ? s.selection : null;
      return { ...s, model, modelVersion: s.modelVersion + 1, snapshotError: null, selection: keep };
    }
    case 'snapshot_error':
      return { ...s, snapshotError: a.message };
    case 'fault':
      return { ...s, fault: a.message };
    case 'view':
    {
      // Pressing the view already shown is the way back to all of it.
      const cameraCue: CsState['cameraCue'] = { kind: 'overview', n: s.cameraCue.n + 1 };
      if (a.mode === s.view) return { ...s, place: null, cameraCue };
      return { ...s, view: a.mode, colourBy: a.mode === 'map' ? 'language' : 'community', place: null, cameraCue };
    }
    case 'colour_by':
      return { ...s, colourBy: a.by };
    case 'estate':
      return { ...s, estate: a.estate };
    case 'place': {
      const cameraCue: CsState['cameraCue'] = a.fly ? { kind: a.path === null ? 'overview' : 'focus', n: s.cameraCue.n + 1 } : s.cameraCue;
      if (s.selection === null) return { ...s, place: a.path, cameraCue };
      return { ...s, place: a.path, selection: null, history: [...s.history, s.selection].slice(-50), highlight: null, follow: null, cameraCue };
    }
    case 'coverage':
      return { ...s, coverage: a.coverage };
    case 'server': {
      const e = a.event;
      switch (e.type) {
        case 'hello': {
          if (!s.hello || s.hello.boot === e.boot) return { ...s, hello: e };
          // Another run of the server gives the same actor ids to others: the past cannot be told by them.
          return { ...s, hello: e, actors: {}, people: [], me: null, presence: [], captions: {}, follow: null, work: null, timeline: { ...s.timeline, mode: 'live', t: null } };
        }
        case 'delta': {
          if (!s.model) return s;
          const d = deltaOf(e);
          // An analytics pass that changed nothing still takes a revision, without moving the layout.
          const moved = [d.added_nodes, d.changed_nodes, d.removed_nodes, d.added_edges, d.removed_edges].some((l) => l.length > 0);
          const model = updateModel(s.model, d);
          const snap = model.snapshot;
          const addedAt = d.added_nodes.length ? { ...s.addedAt } : s.addedAt;
          for (const nd of d.added_nodes) if (addedAt[nd.id] === undefined) addedAt[nd.id] = d.generated_at_ms || a.nowMs;
          const selection = s.selection !== null && model.index.has(s.selection) ? s.selection : null;
          const hello = s.hello ? { ...s.hello, revision: d.to_revision, nodes: snap.nodes.length, edges: snap.edges.length } : s.hello;
          return { ...s, model, modelVersion: s.modelVersion + 1, addedAt, selection, hello, hud: { ...s.hud, settled: s.hud.settled && !moved } };
        }
        case 'settled':
          return { ...s, hud: { ...s.hud, settled: true } };
        case 'presence':
          return recordPresence(s, presenceOf(e));
        case 'roster': {
          // Agents this page knows that the server no longer lists have gone.
          const listed = new Set(e.agents.map((p) => p.actor_label));
          const actors = { ...s.actors };
          for (const a of Object.values(actors)) {
            if (a.agent && !listed.has(a.label)) actors[a.id] = { ...a, focus: null, agent: { ...a.agent, action: 'left' } };
          }
          const follow = s.follow !== null && actors[s.follow]?.agent?.action === 'left' ? null : s.follow;
          return e.agents.reduce(recordPresence, { ...s, actors, follow, feed: { on: e.feed, lastMs: e.last_activity_ms } });
        }
        case 'you':
          return { ...s, self: e.name, me: e.actor };
        case 'people': {
          const people = e.people.map((p) => p.actor);
          const actors = { ...s.actors };
          for (const p of e.people) {
            const known = actors[p.actor];
            if (known?.label === p.actor_label && known.lastSeenMs > p.ts_ms) {
              if (known.number !== p.actor_number) actors[p.actor] = { ...known, number: p.actor_number };
              continue;
            }
            actors[p.actor] = { id: p.actor, label: p.actor_label, number: p.actor_number, kind: p.actor_kind, focus: placeOf(p) ?? null, lastSeenMs: p.ts_ms };
          }
          // Whoever is no longer listed has gone.
          for (const a of Object.values(actors)) {
            if (a.kind === 'agent' || people.includes(a.id)) continue;
            // Ids are never used again, so only those with a past are kept.
            if (s.presence.some((p) => p.actor === a.id)) actors[a.id] = { ...a, focus: null };
            else delete actors[a.id];
          }
          const followed = s.follow === null ? undefined : actors[s.follow];
          const lost = followed && followed.kind !== 'agent' && !people.includes(followed.id);
          // Another window of this browser may have changed the name.
          const self = e.people.find((p) => p.actor === s.me)?.actor_label ?? s.self;
          return { ...s, self, people, actors, follow: lost ? null : s.follow };
        }
        case 'caption': {
          const c = captionOf(e);
          return { ...s, captions: { ...s.captions, [c.actor]: c } };
        }
        case 'floor':
          return { ...s, floor: floorOf(e) };
        case 'query': {
          const q = queryOf(e);
          // Candidates without nodes ask the user to choose: an earlier answer must not stay lit under the question.
          const highlight: Highlight | null =
            q.node_ids.length || q.path.length
              ? { command: q.command, ids: q.node_ids, path: q.path, edgePairs: q.edge_pairs }
              : q.candidates.length
                ? null
                : s.highlight;
          let next: CsState = { ...s, query: q, asked: a.asked || describeCommand(q.command), highlight };
          // A view command changes the view itself (Session applies it); its nodes are
          // what it concerns, not a place to go.
          if (viewCommandOf(q.command)) {
            return viewCommandOf(q.command)?.kind === 'rewind' ? next : { ...next, highlight: s.highlight };
          }
          // The server lists the chosen node among the candidates too, so they are alternatives, not a reason to wait.
          const first = q.path[0] ?? q.node_ids[0];
          if (first !== undefined && s.model?.index.has(first)) {
            next = reduce(next, { type: 'select', id: first, fly: true });
          }
          return next;
        }
        case 'lag':
          return { ...s, serverLag: { behind: e.behind, atMs: a.nowMs } };
        case 'progress':
          return { ...s, hud: { ...s.hud, progress: { phase: e.phase, done: e.done, total: e.total } } };
        case 'error':
          return { ...s, errors: pushError(s, e.message, a.nowMs) };
      }
      return s;
    }
    case 'select': {
      if (a.id === s.selection && (a.id !== null || s.place === null)) {
        return a.fly ? { ...s, cameraCue: { kind: 'focus', n: s.cameraCue.n + 1 } } : s;
      }
      const history = s.selection !== null ? [...s.history, s.selection].slice(-50) : s.history;
      return {
        ...s,
        // Choosing another node yourself ends following.
        follow: a.id === null ? s.follow : null,
        place: null,
        selection: a.id,
        history,
        highlight: a.id === null ? null : s.highlight,
        cameraCue: a.fly && a.id !== null ? { kind: 'focus', n: s.cameraCue.n + 1 } : s.cameraCue,
      };
    }
    case 'hover':
      return a.id === s.hover ? s : { ...s, hover: a.id };
    case 'back': {
      if (!s.history.length) return { ...s, selection: null, highlight: null };
      const history = s.history.slice(0, -1);
      return { ...s, selection: s.history[s.history.length - 1], place: null, history, cameraCue: { kind: 'focus', n: s.cameraCue.n + 1 } };
    }
    case 'toggle_hide_tests':
      return { ...s, filter: { ...s.filter, hideTests: !s.filter.hideTests } };

    case 'filter':
      return { ...s, filter: { ...s.filter, ...a.patch } };
    case 'tier_mode':
      return { ...s, tierMode: a.mode };
    case 'current_tier':
      return a.tier === s.currentTier ? s : { ...s, currentTier: a.tier };
    case 'timeline': {
      const tl = { ...s.timeline, ...a.patch };
      if (tl.mode === 'live') tl.t = null;
      return { ...s, timeline: tl };
    }
    case 'hud':
      return { ...s, hud: { ...s.hud, ...a.patch } };
    case 'follow': {
      const f = a.actor !== null ? s.actors[a.actor]?.focus : null;
      const at = f !== null && f !== undefined ? reduce(s, { type: 'select', id: f, fly: true }) : s;
      return { ...at, follow: a.actor };
    }
    case 'work': {
      if (a.actor === (s.work?.actor ?? null)) return s;
      return { ...s, work: a.actor === null ? null : { actor: a.actor, data: null, error: null, at: null } };
    }
    case 'work_data': {
      // The answer may come after another agent was chosen.
      if (s.work?.actor !== a.actor) return s;
      const data = a.data ?? s.work.data;
      const first = !s.work.data && !!data?.files.length;
      const work = { ...s.work, data, error: a.error ?? null };
      return { ...s, work, cameraCue: first ? { kind: 'work', n: s.cameraCue.n + 1 } : s.cameraCue };
    }
    case 'work_at':
      return !s.work || s.work.at === a.at ? s : { ...s, work: { ...s.work, at: a.at } };
    case 'earlier':
      return { ...s, earlier: a.open };
    case 'clear_query':
      return { ...s, query: null };
    case 'camera':
      return { ...s, cameraCue: { kind: a.kind, n: s.cameraCue.n + 1 } };
    case 'error':
      return { ...s, errors: pushError(s, a.message, a.nowMs) };
  }
}

export interface Store {
  getState(): CsState;
  dispatch(a: Action): void;
  subscribe(fn: () => void): () => void;
}

export function createStore(init: CsState): Store {
  let state = init;
  const subs = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(a) {
      const next = reduce(state, a);
      if (next !== state) {
        state = next;
        subs.forEach((f) => f());
      }
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

let current: Store | null = null;

export function installStore(s: Store): void {
  current = s;
}

export function getStore(): Store {
  if (!current) throw new Error('Codescape store not installed');
  return current;
}

/** Select a slice of state; re-renders only when the selected value changes (Object.is). */
export function useCs<T>(selector: (s: CsState) => T): T {
  const store = getStore();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

export const dispatch = (a: Action): void => getStore().dispatch(a);
