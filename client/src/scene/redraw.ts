/**
 * When the canvas has to be drawn again. Nothing is drawn while nothing moves:
 * handing a full-window WebGL canvas to the browser costs far more than drawing
 * it, so a scene at rest that redraws sixty times a second is slow for no gain.
 */
import type { CsState } from '../store';

/** The state the scene shows. The rest belongs to the panels. */
const SHOWN = ['view', 'colourBy', 'estate', 'place', 'model', 'selection', 'hover', 'focusHops', 'highlight', 'filter', 'tierMode', 'currentTier', 'actors', 'presence', 'captions', 'timeline', 'follow', 'work', 'cameraCue'] as const satisfies readonly (keyof CsState)[];

export function sceneChanged(a: CsState, b: CsState): boolean {
  return SHOWN.some((k) => a[k] !== b[k]);
}

/** Whether live heat differs enough from what is drawn to be worth a frame. */
export function heatChanged(drawn: Float32Array, live: ArrayLike<number>): boolean {
  for (let i = 0; i < drawn.length; i++) if (Math.abs(drawn[i] - live[i]) > 0.03) return true;
  return false;
}

/** What the canvas shows of the live frames. */
export interface Drawn {
  heat: Float32Array;
  community: Uint32Array;
  /** A moment in the past is shown: live heat is not what is drawn. */
  replaying: boolean;
}

/** Whether a position frame changed anything the map shows. */
export function frameStale(drawn: Drawn, live: { heat: ArrayLike<number>; community: ArrayLike<number> }, byCommunity: boolean): boolean {
  if (!drawn.replaying && heatChanged(drawn.heat, live.heat)) return true;
  return byCommunity && drawn.community.some((c, i) => c !== live.community[i]);
}

/** Lets work through at most once in `ms`; a call it refuses books `later` for when the wait is over. */
export class Throttle {
  private last = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private readonly ms: number,
    private readonly later: () => void,
  ) {}
  ready(nowMs: number): boolean {
    const wait = this.last + this.ms - nowMs;
    if (wait <= 0) {
      this.stop();
      this.last = nowMs;
      return true;
    }
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.later();
    }, wait);
    return false;
  }
  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** Longest gap between two frames of one movement; a longer one means the scene was at rest. */
export const REST_MS = 250;

/** Frames a second over the last movement, and 0 once it is over. */
export class FrameRate {
  private ema = 0;
  private last = -Infinity;
  frame(nowMs: number): void {
    const dt = nowMs - this.last;
    this.last = nowMs;
    if (dt > 0 && dt < REST_MS) this.ema = this.ema ? this.ema * 0.9 + 100 / dt : 1000 / dt;
  }
  read(nowMs: number): number {
    if (nowMs - this.last > 2 * REST_MS) this.ema = 0;
    return Math.round(this.ema);
  }
}
