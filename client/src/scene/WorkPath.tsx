/**
 * What one agent did, on the map: a line from file to file (of a long history only the
 * part the list is at, the rest being quiet marks), brighter towards the latest and
 * strong to and from the chosen file, with a disc on each file it changed and a ring
 * on each it only read. The numbers are labels (Labels.tsx), so that they keep clear
 * of the others.
 */
import { useFrame } from '@react-three/fiber';
import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import { familyId } from '../agents';
import { actorHue } from '../colours';
import { hslToRgb } from '../graph';
import { useCs } from '../store';
import { useWorkShown } from '../work';
import { useScene } from './context';
import { FatLines } from './fatLines';

/** Pixels across: files that are joined, and the others of a long history. */
const MARK = { size: 13, opacity: 1 };
const QUIET = { changed: { size: 9, opacity: 0.7 }, read: { size: 7, opacity: 0.4 } };

/** How strongly a leg is drawn, `age` legs before the last of `count`. */
export function legStrength(age: number, count: number): number {
  return 1 - (0.7 * age) / Math.max(1, count);
}

function markTexture(filled: boolean): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  if (g) {
    g.beginPath();
    g.arc(32, 32, 22, 0, Math.PI * 2);
    g.lineWidth = 16;
    g.strokeStyle = 'rgba(0,0,0,0.85)';
    g.stroke();
    g.lineWidth = 9;
    g.strokeStyle = '#ffffff';
    g.stroke();
    if (filled) {
      g.fillStyle = '#ffffff';
      g.fill();
    }
  }
  return new THREE.CanvasTexture(c);
}

function marks(filled: boolean, { size, opacity }: { size: number; opacity: number }): THREE.Points {
  const material = new THREE.PointsMaterial({ map: markTexture(filled), size, opacity, sizeAttenuation: false, transparent: true, depthTest: false, depthWrite: false });
  const points = new THREE.Points(new THREE.BufferGeometry(), material);
  points.frustumCulled = false;
  points.renderOrder = 7;
  points.raycast = () => undefined;
  return points;
}

/** Put a mark on each of these nodes. */
function place(points: THREE.Points, at: number[], display: Float32Array): void {
  let attribute = points.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (attribute?.count !== at.length) {
    points.geometry.dispose();
    points.geometry = new THREE.BufferGeometry();
    attribute = new THREE.BufferAttribute(new Float32Array(at.length * 3), 3);
    points.geometry.setAttribute('position', attribute);
  }
  at.forEach((i, k) => attribute.setXYZ(k, display[i * 3], display[i * 3 + 1], display[i * 3 + 2]));
  attribute.needsUpdate = true;
  points.visible = at.length > 0;
}

export function WorkPath() {
  const colour = useCs((s) => {
    const w = s.work?.data;
    return w ? (s.actors[w.id] ? familyId(s.actors[w.id], s.actors) : (w.parent_id ?? w.id)) : 0;
  });
  const { frame } = useScene();
  const { rows, legs, from, to } = useWorkShown();
  const drawn = useMemo(
    () => ({
      lines: new FatLines(2.5, 5),
      // The quiet ones first, under the others.
      marks: [
        { joined: false, changed: false, points: marks(false, QUIET.read) },
        { joined: false, changed: true, points: marks(true, QUIET.changed) },
        { joined: true, changed: false, points: marks(false, MARK) },
        { joined: true, changed: true, points: marks(true, MARK) },
      ],
    }),
    [],
  );
  useEffect(
    () => () => {
      drawn.lines.dispose();
      for (const { points: p } of drawn.marks) {
        const material = p.material as THREE.PointsMaterial;
        material.map?.dispose();
        material.dispose();
        p.geometry.dispose();
      }
    },
    [drawn],
  );

  useFrame(({ size }) => {
    const m = frame.model;
    if (!m) return;
    /** The index of a file that is there and not filtered away. */
    const seen = (node: number) => {
      const i = m.index.get(node);
      return i !== undefined && frame.visible[i] ? i : -1;
    };
    const rgb = hslToRgb(actorHue(colour), 0.85, 0.62);
    const s = frame.selectedIndex;
    const chosen = s >= 0 && m.tier[s] === 2 ? m.parent[s] : s;
    drawn.lines.begin(legs.length);
    legs.forEach(([from, to], k) => {
      const [a, b] = [seen(from), seen(to)];
      if (a < 0 || b < 0) return;
      const strength = a === chosen || b === chosen ? 1 : legStrength(legs.length - 1 - k, legs.length);
      drawn.lines.end(frame.display, a, rgb, strength * 0.7);
      drawn.lines.end(frame.display, b, rgb, strength);
    });
    drawn.lines.draw(size);
    for (const { joined, changed, points } of drawn.marks) {
      const on = rows.filter((r, k) => r.changed > 0 === changed && (k >= from && k < to) === joined);
      (points.material as THREE.PointsMaterial).color.setRGB(...rgb);
      place(points, on.map((r) => seen(r.node)).filter((i) => i >= 0), frame.display);
    }
  });

  return (
    <>
      <primitive object={drawn.lines.object} />
      {drawn.marks.map(({ points }) => (
        <primitive key={points.uuid} object={points} />
      ))}
    </>
  );
}
