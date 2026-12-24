/** Lines a few pixels wide, rewritten in place from one frame to the next. */
import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { BG } from './Nodes';

export class FatLines {
  readonly object: LineSegments2;
  private pos = new Float32Array(0);
  private col = new Float32Array(0);
  private points = 0;
  private count = 0;

  constructor(width: number, renderOrder: number) {
    this.object = new LineSegments2(new LineSegmentsGeometry(), new LineMaterial({ vertexColors: true, linewidth: width, transparent: true, opacity: 0.85, depthWrite: false, depthTest: false }));
    this.object.frustumCulled = false;
    this.object.renderOrder = renderOrder;
    this.object.raycast = () => undefined;
  }

  /** Start again, with room for this many segments. */
  begin(segments: number): void {
    this.points = 0;
    if (this.pos.length >= segments * 6) return;
    this.pos = new Float32Array(segments * 6);
    this.col = new Float32Array(segments * 6);
  }

  /** The next end of a segment: node `i` of `display`, `strength` from the background to the colour. */
  end(display: Float32Array, i: number, [r, g, b]: readonly [number, number, number], strength: number): void {
    const v = this.points++ * 3;
    for (let k = 0; k < 3; k++) this.pos[v + k] = display[i * 3 + k];
    this.col[v] = BG.r + (r - BG.r) * strength;
    this.col[v + 1] = BG.g + (g - BG.g) * strength;
    this.col[v + 2] = BG.b + (b - BG.b) * strength;
  }

  draw(size: { width: number; height: number }): void {
    const v = this.points;
    this.object.visible = v > 0;
    this.object.material.resolution.set(size.width, size.height);
    if (!v) return;
    // A new geometry only when the segment count changes; otherwise rewrite in place.
    if (this.count !== v) {
      this.count = v;
      this.object.geometry.dispose();
      const geometry = new LineSegmentsGeometry();
      geometry.setPositions(this.pos.slice(0, v * 3));
      geometry.setColors(this.col.slice(0, v * 3));
      this.object.geometry = geometry;
      return;
    }
    for (const [name, data] of [
      ['instanceStart', this.pos],
      ['instanceColorStart', this.col],
    ] as const) {
      const attribute = this.object.geometry.getAttribute(name) as THREE.InterleavedBufferAttribute;
      (attribute.data.array as Float32Array).set(data.subarray(0, v * 3));
      attribute.data.needsUpdate = true;
    }
  }

  dispose(): void {
    this.object.geometry.dispose();
    this.object.material.dispose();
  }
}
