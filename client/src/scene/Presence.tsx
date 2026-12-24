/**
 * Presence: each actor is a coloured halo that glides to the node it last
 * touched, followed by a fading trail through its recent nodes; the speaker's
 * caption floats as a speech bubble at their focus.
 */
import { Html } from '@react-three/drei';
import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { doingOf, familyId, placeTags, shortName, TAG_LIFT, type PanelRect } from '../agents';
import { hslToRgb } from '../graph';
import { TRAIL_LEN, whoIsHere, type Present } from '../presence';
import { useCs, type Actor } from '../store';
import { trailOf } from '../timeline';
import { useScene } from './context';
import { BG } from './Nodes';
import { springFactor } from './lod';

export function actorHue(id: number): number {
  return (id * 137) % 360;
}
export function actorCss(id: number): string {
  return `hsl(${actorHue(id)} 85% 62%)`;
}

function haloTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  if (g) {
    const grd = g.createRadialGradient(64, 64, 20, 64, 64, 62);
    grd.addColorStop(0, 'rgba(255,255,255,0)');
    grd.addColorStop(0.55, 'rgba(255,255,255,0.15)');
    grd.addColorStop(0.78, 'rgba(255,255,255,0.95)');
    grd.addColorStop(0.86, 'rgba(255,255,255,0.35)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, 128, 128);
  }
  return new THREE.CanvasTexture(c);
}

/** A trail segment fades away over this long, and a little over to draw its end. */
const TRAIL_FADE_MS = 125_000;
/** A tag names what an agent is doing only while that is news. */
const FRESH_MS = 30_000;
/** Names listed at one node before the rest are counted. */
const TAG_LINES = 4;

function ActorHalo({ who, texture, colour, rank }: { who: Present; texture: THREE.Texture; colour: number; rank: number }) {
  const { actor, focus, opacity } = who;
  const { frame } = useScene();
  const sprite = useRef<THREE.Sprite>(null);
  const pos = useRef<THREE.Vector3 | null>(null);
  const [r, g, b] = hslToRgb(actorHue(colour), 0.85, 0.62);
  // A ring a fixed number of pixels across: it marks a place, so it must not grow with the zoom.
  const material = useMemo(() => new THREE.SpriteMaterial({ map: texture, color: new THREE.Color(r, g, b), transparent: true, depthWrite: false, depthTest: false, sizeAttenuation: false }), [texture, r, g, b]);
  useEffect(() => () => material.dispose(), [material]);
  material.opacity = opacity;

  useFrame((state, delta) => {
    // After a rest the last frame may be minutes old.
    const dt = Math.min(delta, 0.05);
    const m = frame.model;
    if (!m || !sprite.current) return;
    const i = m.index.get(focus);
    if (i === undefined) {
      sprite.current.visible = false;
      return;
    }
    const target = new THREE.Vector3(frame.display[i * 3], frame.display[i * 3 + 1], frame.display[i * 3 + 2]);
    if (!pos.current) pos.current = target.clone();
    pos.current.lerp(target, springFactor(dt, 0.25));
    if (pos.current.distanceTo(target) > frame.sceneRadius * 2e-4) state.invalidate();
    else pos.current.copy(target);
    sprite.current.visible = true;
    sprite.current.position.copy(pos.current);
    // Actors sharing a node ring it one outside another; a subagent's ring is smaller.
    const px = (actor.agent?.parent ? 30 : 40) + 12 * Math.min(rank, 4);
    const fov = (state.camera as THREE.PerspectiveCamera).fov;
    const s = (px / state.size.height) * 2 * Math.tan((fov * Math.PI) / 360);
    sprite.current.scale.set(s, s, 1);
  });

  return <sprite ref={sprite} material={material} renderOrder={6} />;
}

function TagLine({ who, colour, now }: { who: Present; colour: number; now: number }) {
  const { actor, opacity } = who;
  const caption = useCs((s) => s.captions[actor.id]);
  const recent = caption && now - caption.ts_ms < 8000 ? caption : null;
  const fresh = actor.agent && now - actor.lastSeenMs < FRESH_MS;
  const { doing, file } = doingOf(actor);
  return (
    <div className="cs-actor-tag" style={{ borderColor: actorCss(colour), opacity }}>
      <span className="cs-actor-dot" style={{ background: actorCss(colour) }} />
      {actor.agent?.parent ? shortName(actor.label) : actor.label}
      {fresh && (
        <span className="cs-actor-doing">
          {doing}
          {file ? ` ${file}` : ''}
        </span>
      )}
      {recent && <div className={`cs-bubble${recent.partial ? ' partial' : ''}`}>{recent.text}</div>}
    </div>
  );
}

/** One stack of names per node, so actors in the same place do not print over each other. */
function NodeTags({ focus, who, now, elements }: { focus: number; who: Present[]; now: number; elements: Map<number, HTMLDivElement> }) {
  const actors = useCs((s) => s.actors);
  const follow = useCs((s) => s.follow);
  const { frame } = useScene();
  const known = useCs((s) => s.model?.index.has(focus) ?? false);
  const group = useRef<THREE.Group>(null);
  useFrame(() => {
    const i = frame.model?.index.get(focus);
    if (i !== undefined) group.current?.position.set(frame.display[i * 3], frame.display[i * 3 + 1], frame.display[i * 3 + 2]);
  });
  // The followed one first, then whoever moved last.
  const listed = [...who].sort((a, b) => Number(b.actor.id === follow) - Number(a.actor.id === follow) || b.actor.lastSeenMs - a.actor.lastSeenMs);
  return (
    <group ref={group} userData={{ tag: focus }}>
      {known && (
        <Html zIndexRange={[20, 0]} style={{ pointerEvents: 'none', transform: `translate(-50%, calc(-100% - ${TAG_LIFT}px))` }}>
          <div
            className="cs-tags"
            ref={(el) => {
              if (el) elements.set(focus, el);
              else elements.delete(focus);
            }}
          >
            {listed.slice(0, TAG_LINES).map((w) => (
              <TagLine key={w.actor.id} who={w} colour={familyId(w.actor, actors)} now={now} />
            ))}
            {listed.length > TAG_LINES && <div className="cs-actor-more">+{listed.length - TAG_LINES} more here</div>}
          </div>
        </Html>
      )}
    </group>
  );
}

/** Where the panels are, relative to the canvas. */
export function panelRects(canvas: Element): PanelRect[] {
  const o = canvas.getBoundingClientRect();
  return Array.from(document.querySelectorAll('.cs-panel, .cs-palette input'), (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left - o.left, top: r.top - o.top, right: r.right - o.left, bottom: r.bottom - o.top };
  });
}

/** Keep tag stacks clear of one another and of the panels. */
function Declutter({ elements }: { elements: Map<number, HTMLDivElement> }) {
  const { frame } = useScene();
  const measured = useRef(-Infinity);
  const panels = useRef<PanelRect[]>([]);
  // Every frame: when drawing stops, the last one has to be right.
  useFrame(({ camera, size, gl }) => {
    const m = frame.model;
    if (!m || !elements.size) return;
    // Panels open, fold and grow now and then; asking where they are costs a layout.
    const now = performance.now();
    if (now - measured.current > 500) {
      measured.current = now;
      panels.current = panelRects(gl.domElement);
    }
    const at = new THREE.Vector3();
    const boxes: { el: HTMLDivElement; x: number; y: number; w: number; h: number }[] = [];
    elements.forEach((el, focus) => {
      const i = m.index.get(focus);
      if (i === undefined) return;
      at.set(frame.display[i * 3], frame.display[i * 3 + 1], frame.display[i * 3 + 2]).project(camera);
      if (at.z > 1) return; // behind the camera, where it is not drawn
      boxes.push({ el, x: ((at.x + 1) / 2) * size.width, y: ((1 - at.y) / 2) * size.height, w: el.offsetWidth, h: el.offsetHeight });
    });
    placeTags(boxes, panels.current, { w: size.width, h: size.height }).forEach((p, k) => {
      const { style } = boxes[k].el;
      style.visibility = p ? '' : 'hidden';
      if (p) style.transform = `translate(${Math.round(p.dx)}px, ${Math.round(p.dy)}px)`;
    });
  });
  return null;
}

/** Wide lines from node to node, fading into the background with age. */
function Trails({ actors, t }: { actors: Actor[]; t: number | null }) {
  const everyone = useCs((s) => s.actors);
  const { frame } = useScene();
  const presence = useCs((s) => s.presence);
  const trails = useMemo(() => {
    const now = t ?? Date.now();
    return actors.slice(0, 32).map((a) => ({ actor: a, nodes: trailOf(presence, a.id, now, TRAIL_LEN) }));
  }, [actors, presence, t]);
  const lines = useMemo(() => {
    const material = new LineMaterial({ vertexColors: true, linewidth: 3.5, transparent: true, opacity: 0.85, depthWrite: false, depthTest: false });
    const object = new LineSegments2(new LineSegmentsGeometry(), material);
    object.frustumCulled = false;
    object.renderOrder = 5;
    object.raycast = () => undefined;
    return object;
  }, []);
  useEffect(() => () => {
    lines.geometry.dispose();
    lines.material.dispose();
  }, [lines]);
  const count = useRef(0);
  const buffers = useMemo(() => ({ pos: new Float32Array(32 * TRAIL_LEN * 6), col: new Float32Array(32 * TRAIL_LEN * 6) }), []);

  useFrame(({ size }) => {
    const m = frame.model;
    if (!m) return;
    lines.material.resolution.set(size.width, size.height);
    const { pos, col } = buffers;
    let v = 0;
    const now = t ?? Date.now();
    for (const { actor, nodes } of trails) {
      const [r, g, b] = hslToRgb(actorHue(familyId(actor, everyone)), 0.85, 0.62);
      for (let k = 1; k < nodes.length; k++) {
        const a = m.index.get(nodes[k - 1].id);
        const c = m.index.get(nodes[k].id);
        if (a === undefined || c === undefined) continue;
        const age = Math.max(0, now - nodes[k].ts) / 120_000;
        const fade = (k / nodes.length) * Math.max(0, 1 - age);
        for (const [idx, f] of [
          [a, fade * 0.5],
          [c, fade],
        ] as const) {
          pos.set(frame.display.subarray(idx * 3, idx * 3 + 3), v * 3);
          col[v * 3] = BG.r + (r - BG.r) * f;
          col[v * 3 + 1] = BG.g + (g - BG.g) * f;
          col[v * 3 + 2] = BG.b + (b - BG.b) * f;
          v++;
        }
      }
    }
    lines.visible = v > 0;
    if (!v) return;
    // A new geometry only when the segment count changes; otherwise rewrite in place.
    if (count.current !== v) {
      count.current = v;
      lines.geometry.dispose();
      const geometry = new LineSegmentsGeometry();
      geometry.setPositions(pos.slice(0, v * 3));
      geometry.setColors(col.slice(0, v * 3));
      lines.geometry = geometry;
    } else {
      for (const [name, data] of [
        ['instanceStart', pos],
        ['instanceColorStart', col],
      ] as const) {
        const attribute = lines.geometry.getAttribute(name) as THREE.InterleavedBufferAttribute;
        (attribute.data.array as Float32Array).set(data.subarray(0, v * 3));
        attribute.data.needsUpdate = true;
      }
    }
  });

  return <primitive object={lines} />;
}

export function Presence() {
  const actorsMap = useCs((s) => s.actors);
  const timeline = useCs((s) => s.timeline);
  const presence = useCs((s) => s.presence);
  const texture = useMemo(() => haloTexture(), []);
  useEffect(() => () => texture.dispose(), [texture]);
  const t = timeline.mode === 'live' ? null : timeline.t;
  const self = useCs((s) => s.self);
  // Nobody announces that they have gone, so look again now and then.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((k) => k + 1), 5000);
    return () => clearInterval(timer);
  }, []);
  const here = useMemo(() => whoIsHere({ actors: actorsMap, presence, self }, t, Date.now()), [actorsMap, presence, self, t, tick]);
  const actors = useMemo(() => here.map((w) => w.actor), [here]);
  const elements = useMemo(() => new Map<number, HTMLDivElement>(), []);
  // Fading writes to materials and buffers directly, which asks for no frame by
  // itself. Whoever is past fading in full, or has a trail, is drawn again as it ages.
  const { invalidate } = useThree();
  const at = t ?? Date.now();
  // A trail of one node has no segment to fade.
  const fading = (a: Actor) => (trailOf(presence, a.id, at, TRAIL_LEN, TRAIL_FADE_MS).length > 1 ? tick : '');
  const faded = here.map((w) => `${w.actor.id}:${w.opacity.toFixed(2)}:${fading(w.actor)}`).join();
  useEffect(() => invalidate(), [faded, invalidate]);
  // No tag for yourself: it would sit on the node you are reading.
  const places = new Map<number, Present[]>();
  for (const w of here) if (!w.self) places.set(w.focus, [...(places.get(w.focus) ?? []), w]);
  const rank = new Map<number, number>();
  const now = Date.now();
  return (
    <>
      {here.map((w) => {
        const k = rank.get(w.focus) ?? 0;
        rank.set(w.focus, k + 1);
        return <ActorHalo key={w.actor.id} who={w} texture={texture} colour={familyId(w.actor, actorsMap)} rank={k} />;
      })}
      {[...places].map(([focus, who]) => (
        <NodeTags key={focus} focus={focus} who={who} now={now} elements={elements} />
      ))}
      <Declutter elements={elements} />
      <Trails actors={actors} t={t} />
    </>
  );
}
