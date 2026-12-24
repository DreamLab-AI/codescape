/**
 * Presence: each actor is a coloured halo that glides to the node it last
 * touched, followed by a fading trail through its recent nodes; the speaker's
 * caption floats as a speech bubble at their focus.
 */
import { Html } from '@react-three/drei';
import { useFrame, useThree } from '@react-three/fiber';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { doingOf, familyId, shortName, TAG_LIFT } from '../agents';
import { actorCss, actorHue } from '../colours';
import { hslToRgb } from '../graph';
import { TRAIL_LEN, whoIsHere, type Present } from '../presence';
import type { PresenceEvent } from '../protocol';
import { useCs, type Actor } from '../store';
import { trailOf } from '../timeline';
import { useWorkShown } from '../work';
import { Who } from '../ui/Who';
import { useScene } from './context';
import { FatLines } from './fatLines';
import { springFactor, still } from './lod';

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
    pos.current.lerp(target, still() ? 1 : springFactor(dt, 0.25));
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
  const model = useCs((s) => s.model);
  const { doing, file } = doingOf(actor, (node) => model?.index.has(node) ?? false);
  return (
    <>
      {recent && <div className={`cs-bubble${recent.partial ? ' partial' : ''}`}>{recent.text}</div>}
      <div className={`cs-actor-tag ${actor.kind === 'agent' ? 'cs-is-agent' : 'cs-is-person'}`} style={{ borderColor: actorCss(colour), opacity }}>
        <Who actor={actor} name={actor.agent?.parent ? shortName(actor.label) : undefined} colour={colour} />
        {fresh && (
          <span className="cs-actor-doing">
            {doing}
            {file ? ` ${file}` : ''}
          </span>
        )}
      </div>
    </>
  );
}

/** One stack of names per node, so actors in the same place do not print over each other. */
function NodeTags({ focus, who, now }: { focus: number; who: Present[]; now: number }) {
  const actors = useCs((s) => s.actors);
  const follow = useCs((s) => s.follow);
  const { frame, tags } = useScene();
  const { invalidate } = useThree();
  const known = useCs((s) => s.model?.index.has(focus) ?? false);
  const group = useRef<THREE.Group>(null);
  const box = useCallback(
    (el: HTMLDivElement | null) => {
      if (el) tags.set(focus, el);
      else tags.delete(focus);
    },
    [tags, focus],
  );
  // A tag that grew, shrank or came needs its place found, and labels may have to move for it.
  const drawnAs = useRef('');
  useEffect(() => {
    const el = tags.get(focus);
    const size = el ? `${el.offsetWidth}x${el.offsetHeight}` : '';
    if (size !== drawnAs.current) invalidate();
    drawnAs.current = size;
  });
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
          {/* Labels.tsx shows it once it has found it a place. */}
          <div className="cs-tags" ref={box} style={{ visibility: 'hidden' }}>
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

/** The live trails to draw: none over a part of a long path, which can be followed only while no other lines cross it. */
export function trailsOf(actors: readonly Actor[], presence: readonly PresenceEvent[], now: number, whole: boolean): { actor: Actor; nodes: ReturnType<typeof trailOf> }[] {
  return whole ? actors.slice(0, 32).map((actor) => ({ actor, nodes: trailOf(presence, actor.id, now, TRAIL_LEN) })) : [];
}

/** Wide lines from node to node, fading into the background with age. */
function Trails({ actors, t }: { actors: Actor[]; t: number | null }) {
  const everyone = useCs((s) => s.actors);
  const { frame } = useScene();
  const presence = useCs((s) => s.presence);
  const { whole } = useWorkShown();
  const trails = useMemo(() => trailsOf(actors, presence, t ?? Date.now(), whole), [actors, presence, t, whole]);
  const lines = useMemo(() => new FatLines(3.5, 5), []);
  useEffect(() => () => lines.dispose(), [lines]);

  useFrame(({ size }) => {
    const m = frame.model;
    if (!m) return;
    lines.begin(32 * TRAIL_LEN);
    const now = t ?? Date.now();
    for (const { actor, nodes } of trails) {
      const rgb = hslToRgb(actorHue(familyId(actor, everyone)), 0.85, 0.62);
      for (let k = 1; k < nodes.length; k++) {
        const a = m.index.get(nodes[k - 1].id);
        const c = m.index.get(nodes[k].id);
        if (a === undefined || c === undefined) continue;
        const age = Math.max(0, now - nodes[k].ts) / 120_000;
        const fade = (k / nodes.length) * Math.max(0, 1 - age);
        lines.end(frame.display, a, rgb, fade * 0.5);
        lines.end(frame.display, c, rgb, fade);
      }
    }
    lines.draw(size);
  });

  return <primitive object={lines.object} />;
}

export function Presence() {
  const actorsMap = useCs((s) => s.actors);
  const timeline = useCs((s) => s.timeline);
  const presence = useCs((s) => s.presence);
  const texture = useMemo(() => haloTexture(), []);
  useEffect(() => () => texture.dispose(), [texture]);
  const t = timeline.mode === 'live' ? null : timeline.t;
  const me = useCs((s) => s.me);
  // Nobody announces that they have gone, so look again now and then.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((k) => k + 1), 5000);
    return () => clearInterval(timer);
  }, []);
  const here = useMemo(() => whoIsHere({ actors: actorsMap, presence, me }, t, Date.now()), [actorsMap, presence, me, t, tick]);
  const actors = useMemo(() => here.map((w) => w.actor), [here]);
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
        <NodeTags key={focus} focus={focus} who={who} now={now} />
      ))}
      <Trails actors={actors} t={t} />
    </>
  );
}
