/** GLSL for impostor nodes (shared by the colour pass and the id-buffer pick pass). */

export const NODE_VERTEX = /* glsl */ `
attribute vec3 iPos;
attribute vec3 iColor;
attribute vec4 iParams; // size, heat, alpha, flags
uniform float uScale;
uniform float uMinPx;
uniform float uViewportH;
uniform float uProjScale;
uniform float uFlat;     // 1 on the map: a disc, not a ball
varying vec2 vUv;
varying vec3 vColor;
varying vec4 vParams;
varying float vRing;      // outer edge of the ring in radii, 0 for none
void main() {
  float size = iParams.x * uScale;
  float flags = iParams.w;
  bool selected = mod(flags, 2.0) >= 1.0;
  bool hover = mod(floor(flags / 2.0), 2.0) >= 1.0;
  bool highlight = mod(floor(flags / 8.0), 2.0) >= 1.0;
  bool ring = selected || hover || highlight;
  vec4 mv = modelViewMatrix * vec4(iPos, 1.0);
  // Keep tiny nodes visible: at least uMinPx on screen once their weight is non-zero.
  float px = size * uProjScale / max(1e-3, -mv.z);
  float minPx = ring ? max(uMinPx, 9.0) : uMinPx;
  if (iParams.x > 0.0 && px < minPx) size *= minPx / max(px, 1e-4);
  // On the map a dot may fill the screen: there the ring is a line, whatever it goes round.
  vRing = ring ? mix(1.32, 1.0 + 10.0 / max(px, minPx), uFlat) : 0.0;
  float reach = ring ? vRing + 0.03 : 1.0;
  float quad = size * reach * (iParams.x > 0.0 ? 1.0 : 0.0);
  mv.xy += position.xy * quad;
  gl_Position = projectionMatrix * mv;
  vUv = position.xy * 2.0 * reach;
  vColor = iColor;
  vParams = iParams;
}
`;

export const NODE_FRAGMENT = /* glsl */ `
uniform vec3 uBg;
uniform float uFlat;
uniform float uEmissive; // 0 = lit only, 1 = fully self-lit community colour
varying vec2 vUv;
varying vec3 vColor;
varying vec4 vParams;
varying float vRing;
void main() {
  float r2 = dot(vUv, vUv);
  float heat = vParams.y;
  float alpha = vParams.z;
  float flags = vParams.w;
  bool selected = mod(flags, 2.0) >= 1.0;
  bool desat = mod(floor(flags / 4.0), 2.0) >= 1.0;
  bool highlight = mod(floor(flags / 8.0), 2.0) >= 1.0;
  if (r2 > 1.0) {
    // Selection / hover / highlight ring outside the sphere.
    float r = sqrt(r2);
    if (vRing < 0.5 || r > vRing) discard;
    float t = (r - 1.0) / (vRing - 1.0);
    float band = smoothstep(0.36, 0.55, t) * (1.0 - smoothstep(0.82, 1.0, t));
    if (band < 0.05) discard;
    vec3 ringCol = selected ? vec3(1.0, 0.92, 0.55) : highlight ? vec3(0.55, 0.95, 1.0) : vec3(0.85);
    gl_FragColor = vec4(ringCol, 1.0);
    return;
  }
  vec3 n = vec3(vUv, sqrt(1.0 - r2));
  vec3 l = normalize(vec3(-0.45, 0.6, 0.65));
  float diff = max(dot(n, l), 0.0);
  float spec = pow(max(dot(reflect(-l, n), vec3(0.0, 0.0, 1.0)), 0.0), 28.0);
  float rim = pow(1.0 - n.z, 2.5);
  vec3 base = vColor;
  if (desat) {
    float lum = dot(base, vec3(0.299, 0.587, 0.114));
    base = mix(base, vec3(lum), 0.85);
  }
  vec3 col = base * (0.28 + 0.78 * diff) + vec3(spec) * 0.35 + base * rim * 0.35;
  // Emissive: the node radiates its own community colour regardless of the
  // light direction, brighter at the centre and on the rim so it reads as a
  // glowing bead rather than a flat disc. Mixed with the lit result so the
  // sphere shading still gives depth cues.
  vec3 glow = base * (0.85 + 0.55 * (1.0 - r2) + 0.6 * rim);
  col = mix(col, max(col, glow), uEmissive);
  col = mix(col, base * (0.96 - 0.2 * smoothstep(0.7, 1.0, r2)), uFlat);
  // Heat: a glow toward warm white. Steady, so that a quiet scene needs no frames.
  col += heat * vec3(1.0, 0.62, 0.25) * (0.6 + 0.8 * rim + 0.4 * (1.0 - r2));
  // Focus+context: composite against the background (opaque, no sorting needed).
  col = mix(uBg, col, alpha);
  gl_FragColor = vec4(col, 1.0);
}
`;

export const PICK_FRAGMENT = /* glsl */ `
varying vec2 vUv;
varying vec4 vParams;
varying float vRing;
varying float vPickId;
void main() {
  if (dot(vUv, vUv) > 1.0) discard;
  float id = vPickId;
  float r = mod(id, 256.0);
  float g = mod(floor(id / 256.0), 256.0);
  float b = floor(id / 65536.0);
  gl_FragColor = vec4(r / 255.0, g / 255.0, b / 255.0, 1.0);
}
`;

/** The pick pass reuses the node vertex shader and adds the instance id. */
export const PICK_VERTEX = NODE_VERTEX.replace('varying float vRing;', 'varying float vRing;\nvarying float vPickId;').replace(
  'vParams = iParams;',
  'vParams = iParams;\n  vPickId = float(gl_InstanceID + 1);',
);
