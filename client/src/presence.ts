/** Who this browser is, and who else is here now. */
import type { PresenceEvent } from './protocol';
import type { Actor } from './store';
import { trailOf } from './timeline';
import type { AgentWork } from './work';

/** Nodes of trail drawn behind each actor. */
export const TRAIL_LEN = 12;
/** An actor is drawn in full for this long after its last event, then fades. */
export const IDLE_FADE_MS = 2 * 60_000;
/** After this long it is not drawn. Same as the server's `STALE_ACTOR_MS`. */
export const GONE_MS = 10 * 60_000;
const FAINTEST = 0.25;

export interface Present {
  actor: Actor;
  /** The node it is at. */
  focus: number;
  /** 1 while active, falling as it idles. */
  opacity: number;
  /** This browser's own actor. */
  self: boolean;
}

export function idleOpacity(idleMs: number): number {
  if (idleMs >= GONE_MS) return 0;
  if (idleMs <= IDLE_FADE_MS) return 1;
  return 1 - ((1 - FAINTEST) * (idleMs - IDLE_FADE_MS)) / (GONE_MS - IDLE_FADE_MS);
}

/** Where an event puts its actor: a node, `null` for nowhere (an empty focus), or `undefined` for no change. */
export function placeOf(e: PresenceEvent): number | null | undefined {
  if (e.node_ids.length) return e.node_ids[e.node_ids.length - 1];
  return e.kind === 'focus' ? null : undefined;
}

/** The actors to draw at `t`, a moment in the replay, or now when `t` is null. */
export function whoIsHere(s: { actors: Record<number, Actor>; presence: readonly PresenceEvent[]; me: number | null }, t: number | null, now: number): Present[] {
  let at = (a: Actor): { focus: number | null; seen: number } | undefined => ({ focus: a.focus, seen: a.lastSeenMs });
  if (t !== null) {
    const then = new Map<number, { focus: number | null; seen: number }>();
    for (const e of s.presence) {
      if (e.ts_ms > t) continue;
      const place = placeOf(e);
      then.set(e.actor, { focus: place === undefined ? (then.get(e.actor)?.focus ?? null) : place, seen: e.ts_ms });
    }
    at = (a) => then.get(a.id);
  }
  const out: Present[] = [];
  for (const actor of Object.values(s.actors)) {
    const w = at(actor);
    if (!w || w.focus === null) continue;
    const opacity = idleOpacity((t ?? now) - w.seen);
    if (opacity > 0) out.push({ actor, focus: w.focus, opacity, self: actor.id === s.me });
  }
  return out;
}

/**
 * The nodes agents are at or have just left (at `t`, or now when null), and those
 * of the agent whose work is shown. The scene keeps them open at any zoom, or an overview would fold every agent into
 * its top directory.
 */
export function agentNodes(s: { actors: Record<number, Actor>; presence: readonly PresenceEvent[]; me: number | null; timeline: { t: number | null; mode: string }; work?: { data: AgentWork | null } | null }, now: number): Set<number> {
  const t = s.timeline.mode === 'live' ? null : s.timeline.t;
  const out = new Set<number>(s.work?.data?.files.map((f) => f.node));
  for (const { actor, focus } of whoIsHere(s, t, now)) {
    if (actor.kind !== 'agent') continue;
    out.add(focus);
    for (const { id } of trailOf(s.presence, actor.id, t ?? now, TRAIL_LEN)) out.add(id);
  }
  return out;
}

/** What the server calls whoever brings no name it can use. */
export const NAMELESS = 'guest';

/** A label as people read it: an XR member is known by a public key, too long to show whole. */
export function shownName(label: string): string {
  return /^[0-9a-f]{64}$/.test(label) ? `XR ${label.slice(0, 6)}…${label.slice(-4)}` : label;
}

const ORDINAL = new Intl.PluralRules('en', { type: 'ordinal' });
const ENDS: Partial<Record<Intl.LDMLPluralRule, string>> = { one: 'st', two: 'nd', few: 'rd' };

/** Who an actor is, in words: the kind comes first, so that no name can say it. */
export function spokenKind(actor: Pick<Actor, 'kind' | 'number'>): string {
  if (actor.kind === 'agent') return 'agent';
  const n = actor.number;
  return n ? `${n}${ENDS[ORDINAL.select(n)] ?? 'th'} person called` : 'person';
}

/** The same with the name, for a tooltip: quoted and isolated, as nothing can be drawn in one. */
export function inWords(actor: Pick<Actor, 'kind' | 'number' | 'label'>): string {
  return `${spokenKind(actor)} “\u2068${shownName(actor.label)}\u2069”`;
}

const NAME_KEY = 'codescape.name';
/** Longest name, in characters; the server cuts to the same. */
export const NAME_MAX = 40;

/**
 * A usable name, or null when nothing is left of it. The server decides what may
 * be in a name and says what it made of this one (`you`).
 */
export function cleanName(raw: string | null): string | null {
  // Joiners stay: Persian and Sinhala, among others, are spelt with them.
  const n = (raw ?? '').replace(/\s+/g, ' ').replace(/(?![\u200c\u200d])\p{C}/gu, '').trim();
  return [...n].slice(0, NAME_MAX).join('').trim() || null;
}

/** Keep `name` for the next visit; storage can be blocked, and then it lasts for this page. */
export function keepName(name: string): void {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {
    // Blocked storage: nothing to keep it in.
  }
}

const TOKEN_KEY = 'codescape.browser';
let pageToken = '';

/**
 * What the server knows this browser by: random, made here once, and told to nobody
 * else. It says "the same browser as before" and nothing about whose it is.
 */
export function browserToken(): string {
  const good = (t: string | null): t is string => /^[0-9a-f]{32}$/.test(t ?? '');
  try {
    const kept = localStorage.getItem(TOKEN_KEY);
    if (good(kept)) return kept;
  } catch {
    // Blocked storage: this page and its voice are still one person.
  }
  if (!pageToken) pageToken = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    localStorage.setItem(TOKEN_KEY, pageToken);
  } catch {
    // As above.
  }
  return pageToken;
}

/** This browser's own name. Two browsers with one default would only be told apart by a number. */
export function browserName(): string {
  try {
    const kept = cleanName(localStorage.getItem(NAME_KEY));
    if (kept) return kept;
  } catch {
    // Blocked storage: a new name each time.
  }
  const name = `desktop-${Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0')}`;
  keepName(name);
  return name;
}
