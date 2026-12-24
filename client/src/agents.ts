/** What the agent list and name tags show: pure functions over the store's actors. */
import { GONE_MS, IDLE_FADE_MS } from './presence';
import { overlaps, type Box } from './scene/labelSelect';
import type { Actor, Feed } from './store';

const DOING: Record<string, string> = {
  read: 'reading',
  search: 'searching',
  edit: 'editing',
  write: 'writing',
  run: 'running a command',
  delegate: 'delegating',
  web: 'on the web',
  tool: 'using a tool',
  thinking: 'thinking',
  started: 'starting',
  idle: 'idle',
};
/** Actions that are about a file. */
const ABOUT_FILE = new Set(['read', 'search', 'edit', 'write']);

/** A subagent's own part of its label; the list shows it under its session. */
export function shortName(label: string): string {
  return label.slice(label.indexOf('/') + 1);
}

/** The actor whose colour this one wears: its session's, for a subagent. */
export function familyId(actor: Actor, actors: Record<number, Actor>): number {
  const parent = actor.agent?.parent;
  if (!parent) return actor.id;
  return Object.values(actors).find((a) => a.label === parent)?.id ?? actor.id;
}

/** `editing a.rs`, or just `running a command`. A file is named only while it is on the map. */
export function doingOf(actor: Actor, onMap: (node: number) => boolean): { doing: string; file: string | null } {
  const action = actor.agent?.action ?? '';
  const { file = null, node = null } = actor.agent ?? {};
  const path = ABOUT_FILE.has(action) && node !== null && onMap(node) ? file : null;
  return { doing: DOING[action] ?? 'active', file: path ? path.slice(path.lastIndexOf('/') + 1) : null };
}

export function ago(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.floor(ms / 1000))} s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`;
  return `${Math.floor(ms / 3_600_000)} h`;
}

export interface AgentRow {
  actor: Actor;
  name: string;
  /** 1 for a subagent listed under its session. */
  depth: 0 | 1;
  doing: string;
  file: string | null;
  /** Idle, or silent long enough to be doubted. */
  quiet: boolean;
  age: number;
}

/** Agents here now, each session followed by its subagents, in a stable order. */
export function agentRows(actors: Record<number, Actor>, now: number, onMap: (node: number) => boolean): AgentRow[] {
  const here = Object.values(actors)
    .filter((a) => a.kind === 'agent' && a.agent?.action !== 'left' && now - a.lastSeenMs < GONE_MS)
    .sort((a, b) => a.label.localeCompare(b.label));
  const labels = new Set(here.map((a) => a.label));
  const row = (actor: Actor, depth: 0 | 1): AgentRow => {
    const age = Math.max(0, now - actor.lastSeenMs);
    return { actor, depth, age, name: depth ? shortName(actor.label) : actor.label, ...doingOf(actor, onMap), quiet: actor.agent?.action === 'idle' || age > IDLE_FADE_MS };
  };
  const child = (a: Actor) => !!a.agent?.parent && labels.has(a.agent.parent);
  return here.filter((a) => !child(a)).flatMap((top) => [row(top, 0), ...here.filter((a) => a.agent?.parent === top.label).map((a) => row(a, 1))]);
}

/** Why the list is empty, so that an empty timeline is not read as idle agents. */
export function feedNotice(feed: Feed | null, listed: number, now: number): string | null {
  if (!feed) return null;
  if (!feed.on) return 'No agent feed: this server does not accept agent activity.';
  if (feed.lastMs === null) return 'No agent feed: nothing has been received since the server started.';
  return listed ? null : `No agents here now. Last activity ${ago(now - feed.lastMs)} ago.`;
}

export interface TagBox {
  /** The node the tag names, screen px. */
  x: number;
  y: number;
  /** The tag's size. */
  w: number;
  h: number;
  /** Where it was last drawn: it stays there unless a much nearer place is free. */
  last?: Shift | null;
}

/** How far a tag is drawn from its usual place, px. */
export interface Shift {
  dx: number;
  dy: number;
}

/** What a tag must not cover. */
export interface TagSurroundings {
  panels: readonly Box[];
  /** Labels no tag may cover: repositories, and what is selected or pointed at. */
  firm?: readonly Box[];
  /** Labels that give way when a tag has nowhere else to go. */
  labels?: readonly Box[];
}

/** A tag's bottom edge is usually this far above its node. */
export const TAG_LIFT = 34;
const GAP = 2;
/** Half the size of the ring round a node with someone at it. */
const RING = 21;
/** Furthest a tag goes from its usual place, in px: further, and it would name another. */
const REACH = 150;

/** A tag keeps its place unless one this much nearer is free. */
const STAY = 40;

const far = (s: Shift) => Math.abs(s.dx) + Math.abs(s.dy);

/** Where a tag is drawn when moved by `at`. */
export function tagRect(t: TagBox, at: Shift): Box {
  const bottom = t.y - TAG_LIFT + at.dy;
  return { left: t.x + at.dx - t.w / 2, right: t.x + at.dx + t.w / 2, top: bottom - t.h, bottom };
}

/**
 * How far to move each tag so that it is clear of panels, edges, labels, rings
 * and the other tags: the nearest free place, above its node if it can. Null
 * hides it: its node is out of sight, or no place near it is free.
 */
export function placeTags(boxes: readonly TagBox[], around: TagSurroundings, screen: { w: number; h: number }): (Shift | null)[] {
  const { panels, firm = [], labels = [] } = around;
  const out: (Shift | null)[] = boxes.map(() => null);
  const inSight = (t: TagBox) => t.x >= 0 && t.y >= 0 && t.x <= screen.w && t.y <= screen.h && !panels.some((p) => t.x > p.left && t.x < p.right && t.y > p.top && t.y < p.bottom);
  const rings = boxes.filter(inSight).map((t) => ({ left: t.x - RING, right: t.x + RING, top: t.y - RING, bottom: t.y + RING }));
  const placed: Box[] = [];
  // The lowest first, so that those above it move up and away.
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[b].y - boxes[a].y || boxes[a].x - boxes[b].x);
  for (const i of order) {
    const t = boxes[i];
    if (!inSight(t)) continue;
    const range = { left: t.x - t.w * 1.5, right: t.x + t.w * 1.5, top: t.y - TAG_LIFT - REACH - t.h, bottom: t.y + REACH + t.h };
    const near = (l: readonly Box[]) => l.filter((b) => overlaps(range, b));
    const hard = [near(panels), near(firm), near(rings), near(placed)].flat();
    const soft = near(labels);
    const free = (at: Shift, over: readonly Box[]) => {
      const r = tagRect(t, at);
      return r.left >= 0 && r.right <= screen.w && r.top >= 0 && r.bottom <= screen.h && !over.some((b) => overlaps(r, b, GAP));
    };
    const spots = tagSpots(t, near(panels), screen);
    let at = spots.find((s) => free(s, hard) && free(s, soft)) ?? spots.find((s) => free(s, hard));
    // Moving for a few pixels would only make it dance.
    if (t.last && free(t.last, hard) && (!at || far(t.last) - far(at) < STAY)) at = t.last;
    if (!at) continue;
    placed.push(tagRect(t, at));
    out[i] = at;
  }
  return out;
}

/** Places to try, the nearest first. */
function tagSpots(t: TagBox, panels: readonly Box[], screen: { w: number }): Shift[] {
  const across = [0, -t.w / 4, t.w / 4, -t.w / 2, t.w / 2, -t.w, t.w, t.w / 2 - t.x, screen.w - t.w / 2 - t.x];
  for (const p of panels) across.push(p.left - GAP - t.w / 2 - t.x, p.right + GAP + t.w / 2 - t.x);
  const up: number[] = [];
  for (let d = 0; d <= REACH; d += 6) up.push(0 - d);
  const under = TAG_LIFT + RING + GAP + 1 + t.h;
  const down = [0, 6, 12, 24, 36].map((d) => under + d);
  const near = across.filter((dx) => Math.abs(dx) <= t.w);
  return [...up, ...down].flatMap((dy) => near.map((dx) => ({ dx, dy }))).sort((a, b) => far(a) - far(b));
}
