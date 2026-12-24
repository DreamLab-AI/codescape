/** Colours of files and symbols, and the names languages go by. */
import type { Origin } from './net/api';
import type { Lang } from './protocol';

export const LANG_LABEL: Record<Lang, string> = {
  rust: 'Rust',
  type_script: 'TypeScript',
  java_script: 'JavaScript',
  python: 'Python',
  go: 'Go',
  gd_script: 'GDScript',
  cpp: 'C/C++',
  cuda: 'CUDA',
  shell: 'Shell',
  nix: 'Nix',
  markdown: 'Markdown',
  other: 'Other',
};

/** Hex per language: hues apart from one another and light enough for the dark ground. */
const LANG_HEX: Record<Lang, string> = {
  rust: '#e58a57',
  type_script: '#4f9df0',
  java_script: '#ead35a',
  python: '#58c08a',
  go: '#4fd3dc',
  gd_script: '#a884f5',
  cpp: '#ee74a8',
  cuda: '#a4d43f',
  shell: '#c9b48a',
  nix: '#8fb0d8',
  markdown: '#d5dbe6',
  other: '#76839b',
};

/** Vendored, minified and generated files, whatever they are written in. */
export const FOREIGN_HEX = '#414b5e';

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16) / 255) as Rgb;
const LANG_RGB = Object.fromEntries(Object.entries(LANG_HEX).map(([l, h]) => [l, rgb(h)])) as Record<Lang, Rgb>;
export const FOREIGN_RGB = rgb(FOREIGN_HEX);

export const langCss = (l: Lang): string => LANG_HEX[l] ?? LANG_HEX.other;
export const langRgb = (l: Lang): Rgb => LANG_RGB[l] ?? LANG_RGB.other;

export const ORIGIN_LABEL: Record<Origin, string> = { vendored: 'vendored', minified: 'minified', generated: 'generated' };

/** `1,234`, `12.3k`, `1.7M`. */
export function short(n: number): string {
  if (n < 10_000) return n.toLocaleString('en-GB');
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 100_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function actorHue(id: number): number {
  return (id * 137) % 360;
}
export function actorCss(id: number): string {
  return `hsl(${actorHue(id)} 85% 62%)`;
}
