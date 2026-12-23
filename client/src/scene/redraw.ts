/**
 * When the canvas has to be drawn again. Nothing is drawn while nothing moves:
 * handing a full-window WebGL canvas to the browser costs far more than drawing
 * it, so a scene at rest that redraws sixty times a second is slow for no gain.
 */
import type { CsState } from '../store';

/** The state the scene shows. The rest belongs to the panels. */
const SHOWN = ['view', 'colourBy', 'estate', 'place', 'model', 'selection', 'hover', 'focusHops', 'highlight', 'filter', 'tierMode', 'currentTier', 'actors', 'presence', 'captions', 'timeline', 'follow', 'cameraCue'] as const satisfies readonly (keyof CsState)[];

export function sceneChanged(a: CsState, b: CsState): boolean {
  return SHOWN.some((k) => a[k] !== b[k]);
}

/** Whether live heat differs enough from what is drawn to be worth a frame. */
export function heatChanged(drawn: Float32Array, live: ArrayLike<number>): boolean {
  for (let i = 0; i < drawn.length; i++) if (Math.abs(drawn[i] - live[i]) > 0.03) return true;
  return false;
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
