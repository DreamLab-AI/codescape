/** What the agent list and name tags show: pure functions over the store's actors. */
import { GONE_MS, IDLE_FADE_MS } from './presence';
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

/** `editing a.rs`, or just `running a command`. */
export function doingOf(actor: Actor): { doing: string; file: string | null } {
  const action = actor.agent?.action ?? '';
  const path = ABOUT_FILE.has(action) ? actor.agent?.file : null;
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
export function agentRows(actors: Record<number, Actor>, now: number): AgentRow[] {
  const here = Object.values(actors)
    .filter((a) => a.kind === 'agent' && a.agent?.action !== 'left' && now - a.lastSeenMs < GONE_MS)
    .sort((a, b) => a.label.localeCompare(b.label));
  const labels = new Set(here.map((a) => a.label));
  const row = (actor: Actor, depth: 0 | 1): AgentRow => {
    const age = Math.max(0, now - actor.lastSeenMs);
    return { actor, depth, age, name: depth ? shortName(actor.label) : actor.label, ...doingOf(actor), quiet: actor.agent?.action === 'idle' || age > IDLE_FADE_MS };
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
  /** Centre of the tag's bottom edge, screen px. */
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A vertical offset (0 or upwards) per tag so that none covers another; the lowest stays put. */
export function stackTags(boxes: readonly TagBox[], gap = 2): number[] {
  const dy = new Array<number>(boxes.length).fill(0);
  const placed: TagBox[] = [];
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[b].y - boxes[a].y || boxes[a].x - boxes[b].x);
  for (const i of order) {
    const box = { ...boxes[i] };
    for (;;) {
      const hit = placed.find((p) => Math.abs(p.x - box.x) < (p.w + box.w) / 2 && box.y > p.y - p.h - gap && box.y - box.h - gap < p.y);
      if (!hit) break;
      box.y = hit.y - hit.h - gap;
    }
    placed.push(box);
    dy[i] = box.y - boxes[i].y;
  }
  return dy;
}
