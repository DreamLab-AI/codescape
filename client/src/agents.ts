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
  /** The node the tag names, screen px. */
  x: number;
  y: number;
  /** The tag's size. */
  w: number;
  h: number;
}

/** A panel's edges, screen px. */
export type PanelRect = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

/** A tag's bottom edge is this far above its node. */
export const TAG_LIFT = 34;
const GAP = 2;

/**
 * How far to move each tag so that it is clear of the panels and the screen's
 * edges (sideways) and of the other tags (upwards; the lowest stays put). Null
 * hides it: its node is out of sight, or the nearest room would name another
 * place. The agent list still has the agent.
 */
export function placeTags(boxes: readonly TagBox[], panels: readonly PanelRect[], screen: { w: number; h: number }): ({ dx: number; dy: number } | null)[] {
  const covered = (x: number, bottom: number, w: number, h: number) =>
    panels.some((p) => x + w / 2 > p.left && x - w / 2 < p.right && bottom > p.top && bottom - h < p.bottom);
  const out: ({ dx: number; dy: number } | null)[] = boxes.map(() => null);
  const placed: TagBox[] = [];
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[b].y - boxes[a].y || boxes[a].x - boxes[b].x);
  for (const i of order) {
    const { x, y, w, h } = boxes[i];
    if (x < 0 || y < 0 || x > screen.w || y > screen.h || covered(x, y, 0, 0)) continue;
    const bottom = y - TAG_LIFT;
    const side = [x, w / 2, screen.w - w / 2, ...panels.flatMap((p) => [p.left - GAP - w / 2, p.right + GAP + w / 2])]
      .filter((c) => c >= w / 2 && c <= screen.w - w / 2 && Math.abs(c - x) <= w && !covered(c, bottom, w, h))
      .sort((a, b) => Math.abs(a - x) - Math.abs(b - x))[0];
    if (side === undefined) continue;
    const box = { x: side, y: bottom, w, h };
    for (;;) {
      const hit = placed.find((p) => Math.abs(p.x - box.x) < (p.w + box.w) / 2 && box.y > p.y - p.h - GAP && box.y - box.h - GAP < p.y);
      if (!hit) break;
      box.y = hit.y - hit.h - GAP;
    }
    if (covered(box.x, box.y, w, h)) continue;
    placed.push(box);
    out[i] = { dx: box.x - x, dy: box.y - bottom };
  }
  return out;
}
