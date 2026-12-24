/**
 * Wires the store to the server (or the demo feed): snapshot loading, the
 * positions pipeline with acks, the events socket, View/Focus requests, and
 * the command path.
 */
import { agentNodes, browserName, browserToken, cleanName, inWords, keepName, NAMELESS } from './presence';
import { CLIENT_ONLY, HELP_TEXT, parseLocalCommand, serverPhrase, tellsWork, viewCommandOf, type LocalCommand } from './commands';
import { buildDemoWorld, DemoFeed, demoQuery } from './demo/demoGraph';
import { Api } from './net/api';
import { resolveEndpoints, backoffDelay, isDemo, newSessionKey, withQuery, type Endpoints } from './net/config';
import { EventsSocket } from './net/EventsSocket';
import { FramePipeline, type Applied } from './net/FramePipeline';
import { PositionsSocket } from './net/PositionsSocket';
import type { ClientEvent, QueryResult, ServerEvent, Tier } from './protocol';
import { createStore, initialState, installStore, type Store } from './store';

interface LiveStats {
  lastSeq: number;
  unknown: number;
}

/** Deltas held while a snapshot loads; past this the oldest go, and the gap they leave reloads again. */
const PENDING_CAP = 256;
/** How long after an edit the estate is read again. */
const ESTATE_DELAY_MS = 3000;
/** A server lag report counts this long: the server repeats it every second while it lasts. */
export const LAG_TTL_MS = 3000;

export class Session {
  readonly store: Store;
  readonly endpoints: Endpoints;
  readonly api: Api;
  readonly pipeline: FramePipeline;
  readonly demo: boolean;
  private readonly live: LiveStats = { lastSeq: 0, unknown: 0 };
  /** Called when a position frame has been applied; the scene sets it. */
  onFrame: (() => void) | null = null;
  /** Scene radius estimate, refreshed by the scene from the live positions. */
  sceneRadius = 400;
  private positions: PositionsSocket | null = null;
  private events: EventsSocket | null = null;
  private feed: DemoFeed | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private unsub: (() => void) | null = null;
  private snapshotAttempts = 0;
  /** A snapshot request (or its retry) is outstanding; there is never more than one. */
  private loading = false;
  private estateTimer: ReturnType<typeof setTimeout> | null = null;
  private loadTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by stop(), so a request from before it is ignored when it lands. */
  private run = 0;
  /** The server restarted while a snapshot was in flight: what lands is the old graph. */
  private staleLoad = false;
  /** The events socket closed, or never opened, since the last `hello`. */
  private feedLost = false;
  /** Deltas that arrived while no snapshot could take them. */
  private pending: Extract<ServerEvent, { type: 'delta' }>[] = [];
  private lastResync = 0;
  private lastView = '';
  /** Commands sent on the events socket and not yet answered, oldest first. */
  private unanswered: { text: string; sent: string; view: boolean }[] = [];
  /** The last utterance heard on the voice socket. */
  private heard = '';
  /** Links this page's sockets server-side (`?session=`). */
  readonly sessionKey = newSessionKey();
  private readonly repo: string | null;
  /** This browser's name is its own, not one a link gave it. */
  private chosen: boolean;

  constructor(loc: Location = window.location) {
    this.endpoints = resolveEndpoints(loc);
    this.demo = isDemo(loc.search);
    const params = new URLSearchParams(loc.search);
    const linked = cleanName(params.get('name'));
    this.chosen = !linked;
    const self = this.demo ? '' : (linked ?? browserName());
    const view = params.get('view') === 'graph' ? 'graph' : 'map';
    this.store = createStore(initialState({ demo: this.demo, server: this.endpoints.label, self, view }));
    installStore(this.store);
    this.repo = params.get('repo');
    this.api = new Api(this.endpoints.http, this.repo);
    this.pipeline = new FramePipeline(
      (r) => this.onApplied(r),
      (reason, b) => this.store.dispatch({ type: 'error', message: `frame rejected (${reason}, 0x${b.toString(16)})`, nowMs: Date.now() }),
    );
  }

  /** This browser's name, as everyone else sees it. */
  get name(): string {
    return this.store.getState().self;
  }

  /** Take a new name, for this visit and later ones. */
  rename(raw: string): void {
    const name = cleanName(raw);
    if (!name || name === this.name || this.demo) return;
    keepName(name);
    this.chosen = true;
    this.store.dispatch({ type: 'self', name });
    this.send({ type: 'hello', name, kind: 'human' });
  }

  /** The first word on an events or voice socket. Not in the address: proxies write those down. */
  introduction(): ClientEvent {
    return { type: 'hello', name: this.name, kind: 'human', browser: browserToken() };
  }

  /** The server's word on our name: it may have cleaned it, or refused it and kept the last. */
  private onNamed(e: Extract<ServerEvent, { type: 'you' }>): void {
    const changed = e.name !== this.name;
    this.store.dispatch({ type: 'server', event: e, nowMs: Date.now() });
    // A name from a link is for this visit; the server's name for the nameless is no choice.
    if (changed && this.chosen && e.name !== NAMELESS) keepName(e.name);
  }

  start(): void {
    let lastModel = 0;
    let lastSel: number | null = null;
    let lastTier: Tier | null = null;
    let lastActors: unknown = null;
    let lastViewMode: unknown = null;
    this.unsub = this.store.subscribe(() => {
      const s = this.store.getState();
      if (s.modelVersion !== lastModel && s.model) {
        lastModel = s.modelVersion;
        this.pipeline.setModel(s.model, this.sceneRadius);
      }
      const selChanged = s.selection !== lastSel;
      if (selChanged) {
        lastSel = s.selection;
        this.send({ type: 'focus', node_id: s.selection ?? 0 });
      }
      const tier = s.tierMode === 'auto' ? s.currentTier : s.tierMode;
      if (tier !== lastTier || selChanged || s.actors !== lastActors || s.view !== lastViewMode) {
        lastViewMode = s.view;
        lastTier = tier;
        lastActors = s.actors;
        this.sendView();
      }
    });
    this.timers.push(setInterval(() => this.publishHud(), 500));
    if (this.demo) this.startDemo();
    else this.startLive();
  }

  stop(): void {
    this.unsub?.();
    this.timers.forEach((t) => clearInterval(t));
    this.positions?.stop();
    this.events?.stop();
    this.feed?.stop();
    this.timers = [];
    if (this.estateTimer) clearTimeout(this.estateTimer);
    this.estateTimer = null;
    if (this.loadTimer) clearTimeout(this.loadTimer);
    this.loadTimer = null;
    this.run++;
    this.loading = false;
    this.staleLoad = false;
    this.feedLost = false;
    this.pending = [];
    this.lastView = '';
    this.positions = null;
    this.events = null;
    this.feed = null;
  }

  /** Stop and release the decoder worker (page teardown). */
  dispose(): void {
    this.stop();
    this.pipeline.dispose();
  }

  // ------------------------------------------------------------ wiring

  /** Socket URL with the session, repo and (for positions) initial tier; on the others we introduce ourselves first. */
  socketUrl(kind: 'events' | 'positions' | 'voice'): string {
    return withQuery(this.endpoints[kind], {
      session: this.sessionKey,
      repo: this.repo,
      hello: kind === 'positions' ? null : '1',
      tier: kind === 'positions' ? this.currentView().tier : null,
    });
  }

  private startDemo(): void {
    const world = buildDemoWorld(5000);
    this.sceneRadius = world.radius;
    this.store.dispatch({ type: 'connection', channel: 'events', patch: { status: 'open', url: 'demo' } });
    this.store.dispatch({ type: 'connection', channel: 'positions', patch: { status: 'open', url: 'demo' } });
    this.store.dispatch({ type: 'snapshot', snapshot: world.snapshot });
    this.feed = new DemoFeed(
      world,
      () => this.store.getState().model,
      (frame) => this.pipeline.push(frame),
      (e) => this.onServerEvent(e),
    );
    this.feed.start();
  }

  private startLive(): void {
    this.events = new EventsSocket(
      () => this.socketUrl('events'),
      (status, attempts, detail) => {
        if (status === 'closed') this.feedLost = true;
        this.store.dispatch({ type: 'connection', channel: 'events', patch: { status, attempts, detail, url: this.endpoints.events } });
      },
      () => this.onEventsOpen(),
      (e) => this.onEventsEvent(e),
    );
    this.store.dispatch({ type: 'connection', channel: 'positions', patch: { status: 'idle', url: this.endpoints.positions, detail: 'waiting for snapshot' } });
    this.loadSnapshot();
    this.events.start();
  }

  /** Every (re)connect of /ws/events re-identifies and restates this client's View and Focus. */
  private onEventsOpen(): ClientEvent[] {
    const s = this.store.getState();
    this.unanswered = []; // answers to the old connection's commands will not come
    const view = this.currentView();
    this.lastView = `${view.tier}:${view.focus_files.join(',')}`;
    return [this.introduction(), view, { type: 'focus', node_id: s.selection ?? 0 }];
  }

  /**
   * (Re)open /ws/positions. Called only once a snapshot has been adopted, so the
   * join keyframe always lands on a populated id→index map; a resync restarts it
   * to get a fresh keyframe.
   */
  private startPositions(): void {
    this.positions?.stop();
    const url = this.socketUrl('positions');
    this.positions = new PositionsSocket(() => url, this.pipeline, (status, attempts, detail) =>
      this.store.dispatch({ type: 'connection', channel: 'positions', patch: { status, attempts, detail, url } }),
    );
    this.positions.start();
  }

  /** Fetch the graph afresh, unless a request is already on its way. */
  private loadSnapshot(): void {
    if (this.loading) return;
    this.loading = true;
    this.fetchSnapshot();
  }

  private fetchSnapshot(): void {
    const run = this.run;
    this.api
      .snapshot('l2')
      .then((snap) => {
        if (run !== this.run) return;
        this.snapshotAttempts = 0;
        if (this.staleLoad) {
          this.staleLoad = false;
          this.fetchSnapshot();
          return;
        }
        this.loading = false;
        // The store subscription adopts the model into the pipeline synchronously.
        this.store.dispatch({ type: 'snapshot', snapshot: snap });
        const held = this.pending;
        this.pending = [];
        held.forEach((d) => this.onDelta(d));
        if (!this.checkRepo()) this.startPositions();
        this.loadCoverage(run);
        this.loadEstate();
      })
      .catch((err: unknown) => {
        if (run !== this.run) return;
        this.store.dispatch({ type: 'snapshot_error', message: String(err instanceof Error ? err.message : err) });
        this.loadTimer = setTimeout(() => this.fetchSnapshot(), backoffDelay(this.snapshotAttempts++));
      });
  }

  /** What the graph leaves out. Only a note in the legend, so a failure costs just that. */
  private loadCoverage(run: number): void {
    this.api
      .health()
      .then((h) => {
        if (run === this.run) this.store.dispatch({ type: 'coverage', coverage: h.coverage ?? null });
      })
      .catch(() => undefined);
  }

  /** Soon rather than now: edits come in bursts, and one answer covers them. */
  private estateSoon(): void {
    if (this.estateTimer) clearTimeout(this.estateTimer);
    this.estateTimer = setTimeout(() => this.loadEstate(), ESTATE_DELAY_MS);
  }

  /** Without it (an older server) the map shows folders and the imports between them. */
  private loadEstate(): void {
    const run = this.run;
    this.api
      .estate()
      .then((estate) => {
        if (run === this.run && estate.links && estate.origins) this.store.dispatch({ type: 'estate', estate });
      })
      .catch(() => undefined);
  }

  /**
   * Apply a delta only to the revision it was made for (as `GraphDelta::apply`
   * does). One the graph already includes is ignored; a gap means an earlier one
   * was lost, so the whole graph is reloaded and later deltas wait for it.
   */
  private onDelta(e: Extract<ServerEvent, { type: 'delta' }>): void {
    const s = this.store.getState();
    if (s.fault) return;
    const held = s.model?.snapshot.revision;
    if (this.loading || held === undefined) {
      this.pending.push(e);
      if (this.pending.length > PENDING_CAP) this.pending.shift();
      return;
    }
    if (e.to_revision <= held) return;
    if (e.from_revision === held) {
      this.store.dispatch({ type: 'server', event: e, nowMs: Date.now() });
      // New files have to be judged, and an analytics pass may follow a manifest edit.
      if (this.store.getState().estate) this.estateSoon();
      return;
    }
    this.pending.push(e);
    this.loadSnapshot();
  }

  /** `hello` opens every connection, and follows a report that events were dropped. */
  private onHello(e: Extract<ServerEvent, { type: 'hello' }>): void {
    const { hello: prev } = this.store.getState();
    this.store.dispatch({ type: 'server', event: e, nowMs: Date.now() });
    const had = this.positions !== null;
    if (this.checkRepo() || this.demo) return;
    // A restarted server counts revisions from 1 again and usually keeps its epoch, so
    // equal numbers after a lost connection do not mean an equal graph: always reload then.
    const restarted = this.feedLost || (prev !== null && (prev.epoch !== e.epoch || e.revision < prev.revision));
    this.feedLost = false;
    if (restarted) this.pending = [];
    if (this.loading) {
      this.staleLoad ||= restarted;
      return;
    }
    const held = this.store.getState().model?.snapshot;
    if (!held) return;
    if (restarted || held.epoch !== e.epoch || e.revision > held.revision) this.loadSnapshot();
    else if (!had) this.startPositions();
  }

  /**
   * Compare the loaded graph's repository with the one the sockets serve. Ids
   * are interned per repository, so on a mismatch nothing live may be applied:
   * positions stop, deltas are dropped, and the page says so. Returns true on a
   * mismatch.
   */
  private checkRepo(): boolean {
    const s = this.store.getState();
    const loaded = s.model?.snapshot.repo;
    const live = s.hello?.repo;
    const wrong = loaded !== undefined && live !== undefined && loaded !== live;
    const fault = wrong ? `This page loaded the “${loaded}” graph but the live feed is for “${live}”. Live updates are off; reload the page.` : null;
    if (fault !== s.fault) this.store.dispatch({ type: 'fault', message: fault });
    if (wrong) {
      this.positions?.stop();
      this.positions = null;
    }
    return wrong;
  }

  /**
   * Events socket: the server answers one question to the model and one plain command at
   * a time, says which words each answer is to, and refuses extra ones at once.
   */
  private onEventsEvent(e: ServerEvent): void {
    let asked: string | undefined;
    if (e.type === 'query') {
      const at = this.unanswered.findIndex((u) => u.sent === e.asked);
      asked = this.unanswered.splice(Math.max(0, at), 1)[0]?.text;
    } else if (e.type === 'error') {
      if (e.message.startsWith('busy')) this.unanswered.pop();
      else this.unanswered.shift();
    }
    this.onServerEvent(e, asked);
  }

  /** Voice socket: the final caption precedes the answer to it. */
  onVoiceEvent(e: ServerEvent): void {
    if (e.type === 'caption' && !e.partial) this.heard = e.text;
    this.onServerEvent(e, e.type === 'query' ? (e.asked ?? this.heard) : undefined);
  }

  private onServerEvent(e: ServerEvent, asked?: string): void {
    if (e.type === 'query') {
      this.onAnswer(e, asked);
      return;
    }
    if (e.type === 'delta') this.onDelta(e);
    else if (e.type === 'hello') this.onHello(e);
    else if (e.type === 'you') this.onNamed(e);
    else this.store.dispatch({ type: 'server', event: e, nowMs: Date.now() });
  }

  /**
   * An answer from either socket or REST. This is the only place a server command
   * changes the view, so typed, spoken and model-parsed commands act alike and once.
   */
  private onAnswer(e: Extract<ServerEvent, { type: 'query' }>, asked?: string): void {
    const view = viewCommandOf(e.command);
    const before = this.store.getState();
    if (view?.kind !== 'back') {
      this.store.dispatch({ type: 'server', event: e, nowMs: Date.now(), asked });
      if (view?.kind === 'follow') {
        // The server knows whom a name means; when it is not one, its answer says so.
        if (e.actors?.length === 1) this.store.dispatch({ type: 'follow', actor: e.actors[0] });
      } else if (view) this.applyLocal(view);
      if (tellsWork(e.command) && e.actors?.length) {
        // One is shown; of several the list is, to choose from.
        this.store.dispatch(e.actors.length === 1 ? { type: 'work', actor: e.actors[0] } : { type: 'earlier', open: true });
      }
      return;
    }
    // This page's history also has clicks and followed actors the server's does not:
    // go back in ours, and say where that led.
    const prev = e.node_ids[0];
    if (!before.history.length && prev !== undefined && prev !== before.selection && before.model?.index.has(prev)) {
      this.store.dispatch({ type: 'select', id: prev, fly: true });
    } else if (before.history.length) this.applyLocal(view);
    const { selection, model } = this.store.getState();
    const i = selection !== before.selection && selection !== null ? model?.index.get(selection) : undefined;
    const answer = i === undefined ? 'Nothing to go back to.' : `Back to ${model!.snapshot.nodes[i].label}.`;
    this.store.dispatch({ type: 'server', event: { ...e, answer }, nowMs: Date.now(), asked });
  }

  private onApplied(r: Applied): void {
    if (this.store.getState().fault) return; // a frame still in the worker when the feed was refused
    this.live.lastSeq = r.seq;
    this.live.unknown = r.unknown;
    this.positions?.ack(r);
    this.onFrame?.();
    // Records for ids we do not know mean our snapshot is behind (missed delta): resync, at most every 5 s.
    if (r.unknown > 0 && !this.demo && performance.now() - this.lastResync > 5000) {
      this.lastResync = performance.now();
      this.loadSnapshot();
    }
  }

  private publishHud(): void {
    const report = this.store.getState().serverLag;
    const serverLag = report && Date.now() - report.atMs <= LAG_TTL_MS ? report.behind : 0;
    this.store.dispatch({
      type: 'hud',
      patch: {
        lastSeq: this.live.lastSeq,
        unknownRecords: this.live.unknown,
        lag: Math.max(this.pipeline.inFlight, serverLag),
      },
    });
  }

  // ------------------------------------------------------------ outbound

  send(e: ClientEvent): void {
    if (this.demo) return;
    this.events?.send(e);
  }

  /** The View this client wants: the streamed tier plus the focused file's symbols. */
  currentView(): Extract<ClientEvent, { type: 'view' }> {
    const s = this.store.getState();
    // The map places everything itself; frames only bring it the files' heat.
    let tier: Tier = s.view === 'map' ? 'l1' : s.tierMode === 'auto' ? s.currentTier : s.tierMode;
    // Files with an agent in them are drawn at overview, so their positions must stream.
    if (tier === 'l0' && s.tierMode === 'auto' && agentNodes(s, Date.now()).size) tier = 'l1';
    const focusFiles: number[] = [];
    if (s.model && s.selection !== null) {
      const i = s.model.index.get(s.selection);
      if (i !== undefined) {
        let j = i;
        while (j >= 0 && s.model.tier[j] > 1) j = s.model.parent[j];
        if (j >= 0 && s.model.tier[j] === 1) focusFiles.push(s.model.ids[j]);
      }
    }
    return { type: 'view', tier, focus_files: focusFiles };
  }

  private sendView(): void {
    const v = this.currentView();
    const key = `${v.tier}:${v.focus_files.join(',')}`;
    if (key === this.lastView) return;
    this.lastView = key;
    this.send(v);
  }

  /**
   * Run a typed command. With a server, it parses and its answer drives the view
   * (`onAnswer`); without one, the local grammar does. Never both, or relative
   * commands (zoom, rewind, back) would run twice. The server takes one command
   * at a time, so a view command given while a question is still being answered
   * acts here instead of being refused.
   */
  command(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const local = parseLocalCommand(trimmed);
    if (local && CLIENT_ONLY.has(local.kind)) {
      this.applyLocal(local);
      return;
    }
    if (!this.demo && this.events && this.store.getState().events.status === 'open') {
      // Whom a name means is for the server to say.
      if (local && local.kind !== 'follow' && this.unanswered.some((u) => !u.view)) {
        this.applyLocal(local);
        return;
      }
      const sent = local ? serverPhrase(local) : trimmed;
      this.unanswered.push({ text: trimmed, sent, view: local !== null });
      this.send({ type: 'command', text: sent });
      return;
    }
    if (local) {
      this.applyLocal(local);
      return;
    }
    const answer = (q: QueryResult) => this.onServerEvent({ type: 'query', ...q }, trimmed);
    if (this.demo) {
      const m = this.store.getState().model;
      if (m) answer(demoQuery(m, trimmed));
      return;
    }
    this.api
      .query(trimmed)
      .then(answer)
      .catch((err: unknown) => this.store.dispatch({ type: 'error', message: `query failed: ${String(err)}`, nowMs: Date.now() }));
  }

  applyLocal(c: LocalCommand): void {
    const d = this.store.dispatch;
    const s = this.store.getState();
    switch (c.kind) {
      case 'overview':
        d({ type: 'select', id: null });
        d({ type: 'camera', kind: 'overview' });
        return;
      case 'zoom_in':
        d({ type: 'camera', kind: 'zoom_in' });
        return;
      case 'zoom_out':
        d({ type: 'camera', kind: 'zoom_out' });
        return;
      case 'back':
        d({ type: 'back' });
        return;
      case 'show_all':
        d({ type: 'filter', patch: { langs: [], community: null, hideTests: false, hideForeign: false } });
        return;
      case 'hide_tests':
        d({ type: 'filter', patch: { hideTests: true } });
        return;
      case 'show_only':
        d({ type: 'filter', patch: { langs: c.lang ? [c.lang] : [], community: c.community } });
        return;
      case 'isolate': {
        let comm = c.community;
        if (comm === null && s.model && s.selection !== null) {
          const i = s.model.index.get(s.selection);
          if (i !== undefined) comm = s.model.community[i];
        }
        d({ type: 'filter', patch: { community: comm } });
        return;
      }
      case 'rewind': {
        const base = s.timeline.t ?? Date.now();
        d({ type: 'timeline', patch: { mode: 'paused', t: base - c.seconds * 1000 } });
        return;
      }
      case 'replay': {
        const first = s.presence[0]?.ts_ms;
        d({ type: 'timeline', patch: { mode: 'replay', t: s.timeline.t ?? first ?? Date.now() - 60_000 } });
        return;
      }
      case 'pause':
        d({ type: 'timeline', patch: { mode: 'paused', t: s.timeline.t ?? Date.now() } });
        return;
      case 'live':
        d({ type: 'timeline', patch: { mode: 'live' } });
        return;
      case 'follow': {
        // Without a server: an exact name, then agents, then anybody it is part of.
        const want = c.actor.toLowerCase();
        const fit = Object.values(s.actors).filter((x) => x.label.toLowerCase().includes(want));
        const best = [fit.filter((x) => x.label.toLowerCase() === want), fit.filter((x) => x.kind === 'agent'), fit].find((l) => l.length) ?? [];
        if (best.length > 1) {
          d({ type: 'error', message: `“${c.actor}” may be any of: ${best.slice(0, 5).map(inWords).join('; ')}`, nowMs: Date.now() });
          return;
        }
        const a = best[0];
        if (a) d({ type: 'follow', actor: a.id });
        else d({ type: 'error', message: `no actor matching “${c.actor}”`, nowMs: Date.now() });
        return;
      }
      case 'stop_following':
        d({ type: 'follow', actor: null });
        return;
      case 'pick': {
        const cand = s.query?.candidates[c.n - 1];
        if (cand) {
          d({ type: 'select', id: cand[1], fly: true });
          d({ type: 'clear_query' });
        } else d({ type: 'error', message: `no candidate number ${c.n}`, nowMs: Date.now() });
        return;
      }
      case 'clear':
        d({ type: 'select', id: null });
        d({ type: 'clear_query' });
        return;
      case 'help':
        this.onServerEvent({ type: 'query', command: 'help', node_ids: [], edge_pairs: [], path: [], candidates: [], answer: HELP_TEXT });
        return;
    }
  }
}
