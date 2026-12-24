/** The button behind push-to-talk: who it says is speaking. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PttButton } from '../ui/PttButton';
import { flush, live, type Live } from './live';

let l: Live;
let root: Root;
let box: HTMLElement;

class Audio {
  state = 'running';
  sampleRate = 48_000;
  audioWorklet = { addModule: () => Promise.resolve() };
  createMediaStreamSource = () => ({ connect: () => undefined });
  close = () => Promise.resolve();
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('AudioContext', Audio);
  vi.stubGlobal('AudioWorkletNode', class { port = { postMessage: () => undefined }; });
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: () => undefined }] }) } });
  l = live('?name=ann');
  l.events().open();
  box = document.body.appendChild(document.createElement('div'));
  root = createRoot(box);
  await act(async () => root.render(<PttButton session={l.session} />));
});
afterEach(() => {
  act(() => root.unmount());
  l.session.dispose();
  box.remove();
  vi.unstubAllGlobals();
});

const key = (type: string) => act(async () => {
  window.dispatchEvent(new KeyboardEvent(type, { key: '`' }));
  await flush();
});
const voice = () => l.sockets('voice');

it('introduces this browser before it asks for the floor, and not in the address', async () => {
  await key('keydown');
  voice()[0].open();
  const [first, second] = voice()[0].json();
  expect(first).toEqual({ type: 'hello', name: 'ann', kind: 'human', browser: localStorage.getItem('codescape.browser') });
  expect(second.type).toBe('start');
  expect(voice()[0].url).not.toMatch(new RegExp(`ann|${first.browser as string}`));
  await key('keyup');
});

it('a new name leaves voice open: it is the same person', async () => {
  await key('keydown');
  voice()[0].open();
  act(() => l.session.rename('bea'));
  act(() => l.events().message({ type: 'you', actor: 7, name: 'bea' }));
  expect(box.querySelector('.cs-ptt.on')).not.toBeNull();
  await key('keyup');
  await key('keydown');
  expect(voice()).toHaveLength(1);
  expect(voice()[0].json().map((m) => m.type)).toEqual(['hello', 'start', 'stop', 'start']);
});
