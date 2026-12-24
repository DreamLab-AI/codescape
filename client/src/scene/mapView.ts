/** Geometry of looking at the map: the plane z = 0 seen by a perspective camera. */
import * as THREE from 'three';
import type { Box } from './labelSelect';

/** Screen pixels per world unit at (x, y, 0). */
export function pxPerUnit(cam: THREE.PerspectiveCamera, height: number, x: number, y: number): number {
  const depth = new THREE.Vector3(x, y, 0).applyMatrix4(cam.matrixWorldInverse).z;
  return height / 2 / Math.tan((cam.fov * Math.PI) / 360) / Math.max(1e-6, -depth);
}

/** The map point under a place on screen, given as fractions from its top left; null above the horizon. */
export function groundPoint(cam: THREE.PerspectiveCamera, fx: number, fy: number): THREE.Vector3 | null {
  const ray = new THREE.Raycaster();
  ray.setFromCamera(new THREE.Vector2(fx * 2 - 1, 1 - fy * 2), cam);
  return ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), new THREE.Vector3());
}

/** What covers the canvas. */
export const PANELS = '.cs-side, .cs-panel, .cs-palette input';

/** Where the panels are, relative to the canvas. */
export function panelRects(canvas: Element): Box[] {
  const o = canvas.getBoundingClientRect();
  const side = document.querySelector('.cs-side');
  // On a small screen the side panels scroll inside one sheet, and only the sheet counts.
  const sheet = side !== null && side.getBoundingClientRect().width > 0;
  const boxes: Box[] = [];
  for (const el of document.querySelectorAll(PANELS)) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || (sheet && el !== side && side.contains(el))) continue;
    boxes.push({ left: r.left - o.left, top: r.top - o.top, right: r.right - o.left, bottom: r.bottom - o.top });
  }
  return boxes;
}

/** The largest upright part of the screen the panels leave free: between the side ones, below the top, above the bottom. */
export function freeArea(size: { w: number; h: number }, panels: readonly Box[]): Box {
  const free: Box = { left: 0, top: 0, right: size.w, bottom: size.h };
  for (const p of panels) {
    const w = p.right - p.left;
    const h = p.bottom - p.top;
    if (w <= 0 || h <= 0) continue;
    // A panel takes the edge it hugs; a wide or central one takes the top or bottom.
    if (w > size.w * 0.35 || (p.left > size.w * 0.2 && p.right < size.w * 0.8)) {
      if (p.top < size.h / 2) free.top = Math.max(free.top, p.bottom);
      else free.bottom = Math.min(free.bottom, p.top);
    } else if (p.right < size.w / 2) free.left = Math.max(free.left, p.right);
    else if (p.left > size.w / 2) free.right = Math.min(free.right, p.left);
  }
  // On a small window the panels leave nothing worth using: then use it all.
  if (free.right - free.left < size.w * 0.25) [free.left, free.right] = [0, size.w];
  if (free.bottom - free.top < size.h * 0.25) [free.top, free.bottom] = [0, size.h];
  return free;
}

/**
 * Where to look straight down so that the circle fills `share` of the free
 * area. Returns the camera's target and its distance from it.
 */
export function fitCircle(c: { x: number; y: number; r: number }, fovDeg: number, size: { w: number; h: number }, free: Box, share = 0.94): { x: number; y: number; distance: number } {
  const room = Math.min(free.right - free.left, free.bottom - free.top) * share;
  const px = room / 2 / Math.max(1e-6, c.r); // pixels per world unit
  const distance = size.h / 2 / Math.tan((fovDeg * Math.PI) / 360) / px;
  const cx = (free.left + free.right) / 2 - size.w / 2;
  const cy = (free.top + free.bottom) / 2 - size.h / 2;
  return { x: c.x - cx / px, y: c.y + cy / px, distance };
}

/** As `fitCircle`, for a box: an estate is wider than it is tall. */
export function fitBox(b: Box, fovDeg: number, size: { w: number; h: number }, free: Box, share = 0.96): { x: number; y: number; distance: number } {
  const px = Math.min((free.right - free.left) / Math.max(1e-6, b.right - b.left), (free.bottom - free.top) / Math.max(1e-6, b.bottom - b.top)) * share;
  const r = Math.min(free.right - free.left, free.bottom - free.top) / 2 / px;
  return fitCircle({ x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2, r }, fovDeg, size, free, 1);
}
