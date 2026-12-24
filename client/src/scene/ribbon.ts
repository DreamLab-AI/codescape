/** Lines with a width in pixels, as quads: shared by the community links and the map's arrows. */
import * as THREE from 'three';

export const RIBBON_VERTEX = /* glsl */ `
attribute vec3 aNext;
attribute float aSide;
attribute float aWidth;
attribute vec4 aColor;
uniform vec2 uViewport;
uniform float uOpacity;
varying vec4 vColor;
varying float vSide;
void main() {
  vec4 a = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  vec4 b = projectionMatrix * modelViewMatrix * vec4(aNext, 1.0);
  vec2 sa = a.xy / a.w * uViewport * 0.5;
  vec2 sb = b.xy / b.w * uViewport * 0.5;
  vec2 dir = normalize(sb - sa + vec2(1e-5, 0.0));
  vec2 nrm = vec2(-dir.y, dir.x);
  a.xy += nrm * aSide * aWidth * 0.5 / (uViewport * 0.5) * a.w;
  gl_Position = a;
  vColor = vec4(aColor.rgb, aColor.a * uOpacity);
  vSide = aSide;
}
`;

export const RIBBON_FRAGMENT = /* glsl */ `
varying vec4 vColor;
varying float vSide;
void main() {
  float edge = 1.0 - smoothstep(0.55, 1.0, abs(vSide));
  gl_FragColor = vec4(vColor.rgb, vColor.a * edge);
}
`;

/** Room for `steps` quads: vertices (a,-1)(a,+1)(b,-1)(b,+1), indexed as two triangles. */
export function ribbonGeometry(steps: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  const verts = steps * 4;
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts * 3), 3).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute('aNext', new THREE.BufferAttribute(new Float32Array(verts * 3), 3).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute('aSide', new THREE.BufferAttribute(new Float32Array(verts), 1));
  g.setAttribute('aWidth', new THREE.BufferAttribute(new Float32Array(verts), 1).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array(verts * 4), 4).setUsage(THREE.DynamicDrawUsage));
  const side = g.getAttribute('aSide').array as Float32Array;
  const idx = new Uint32Array(steps * 6);
  for (let q = 0; q < steps; q++) {
    const v = q * 4;
    side[v] = -1;
    side[v + 1] = 1;
    side[v + 2] = -1;
    side[v + 3] = 1;
    idx.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], q * 6);
  }
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.setDrawRange(0, 0);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}

/** Write quad `q` from `a` to `b`, with a width and colour at each end. */
export function setRibbonStep(g: THREE.BufferGeometry, q: number, a: THREE.Vector3, b: THREE.Vector3, widthA: number, widthB: number, colourA: readonly number[], colourB: readonly number[]): void {
  const pos = g.getAttribute('position').array as Float32Array;
  const nxt = g.getAttribute('aNext').array as Float32Array;
  const wid = g.getAttribute('aWidth').array as Float32Array;
  const col = g.getAttribute('aColor').array as Float32Array;
  for (let k = 0; k < 4; k++) {
    const v = q * 4 + k;
    const far = k >= 2;
    const at = far ? b : a;
    pos[v * 3] = at.x;
    pos[v * 3 + 1] = at.y;
    pos[v * 3 + 2] = at.z;
    // The far end looks on past itself, so both ends share one direction.
    nxt[v * 3] = at.x + b.x - a.x;
    nxt[v * 3 + 1] = at.y + b.y - a.y;
    nxt[v * 3 + 2] = at.z + b.z - a.z;
    wid[v] = far ? widthB : widthA;
    col.set(far ? colourB : colourA, v * 4);
  }
}
