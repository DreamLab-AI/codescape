/** Folders on the map: discs in discs, each a shade lighter than the one it is in. */
import { useFrame } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { mapOf } from '../map/estate';
import { useCs } from '../store';
import { useScene } from './context';

const VERTEX = /* glsl */ `
attribute vec4 iDisc;  // x, y, radius, depth
attribute vec2 iState; // alpha, 0 plain / 1 hovered / 2 selected
varying vec2 vUv;
varying vec4 vDisc;
varying vec2 vState;
void main() {
  vUv = position.xy * 2.02;
  vDisc = iDisc;
  vState = iState;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(iDisc.xy + vUv * iDisc.z, 0.0, 1.0);
}
`;
const FRAGMENT = /* glsl */ `
varying vec2 vUv;
varying vec4 vDisc;
varying vec2 vState;
void main() {
  float r = length(vUv);
  float px = fwidth(r);            // one screen pixel, in radii
  float inside = 1.0 - smoothstep(1.0 - px, 1.0, r);
  if (inside <= 0.0) discard;
  float top = vDisc.w < 0.5 ? 1.0 : 0.0;
  float line = vState.y > 0.5 ? 2.2 : 1.2;
  float edge = smoothstep(1.0 - (line + 1.0) * px, 1.0 - line * px, r);
  // A folder a few pixels wide would be all edge.
  float small = 1.0 - smoothstep(0.08, 0.3, px);
  vec3 tint = vState.y > 0.5 ? vec3(1.0, 0.82, 0.48) : vec3(0.56, 0.68, 0.9);
  float edgeAlpha = (vState.y > 0.5 ? 0.95 : mix(0.2, 0.5, top)) * small;
  float fill = mix(0.05, 0.085, top);
  gl_FragColor = vec4(tint, mix(vState.y > 0.5 ? fill * 1.2 : fill, edgeAlpha, edge) * inside * vState.x);
}
`;

export function Folders() {
  const { frame } = useScene();
  const model = useCs((s) => s.model);
  const estate = useCs((s) => s.estate);
  const map = mapOf({ model, estate });
  const material = useMemo(() => new THREE.ShaderMaterial({ vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, depthTest: false, depthWrite: false }), []);
  useEffect(() => () => material.dispose(), [material]);

  const geometry = useMemo(() => {
    const g = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    g.index = quad.index;
    g.setAttribute('position', quad.getAttribute('position'));
    const n = map?.places.length ?? 0;
    const disc = new Float32Array(Math.max(1, n) * 4);
    map?.places.forEach((p, k) => disc.set([p.x, p.y, p.r, p.depth], k * 4));
    g.setAttribute('iDisc', new THREE.InstancedBufferAttribute(disc, 4));
    g.setAttribute('iState', new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, n) * 2), 2).setUsage(THREE.DynamicDrawUsage));
    g.instanceCount = n;
    return g;
  }, [map]);
  useEffect(() => () => geometry.dispose(), [geometry]);

  const shown = useRef<unknown[]>([]);
  useFrame(() => {
    if (!map || frame.map !== map) return;
    const key = [geometry, frame.placeAlpha, frame.place, frame.hoverPlace];
    if (key.every((v, k) => v === shown.current[k])) return;
    shown.current = key;
    const attribute = geometry.getAttribute('iState') as THREE.InstancedBufferAttribute;
    const state = attribute.array as Float32Array;
    for (let k = 0; k < map.places.length; k++) {
      state[k * 2] = frame.placeAlpha[k];
      state[k * 2 + 1] = k === frame.place ? 2 : k === frame.hoverPlace ? 1 : 0;
    }
    attribute.needsUpdate = true;
  });

  if (!map) return null;
  return <mesh geometry={geometry} material={material} frustumCulled={false} renderOrder={1} raycast={() => null} />;
}
