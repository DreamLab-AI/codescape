/** The button behind push-to-talk: whose name the voice carries. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PttButton } from '../ui/PttButton';
import { flush, live, type FakeSocket, type Live } from './live';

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
const nameOf = (s: FakeSocket) => new URL(s.url).searchParams.get('name');
const voice = () => l.sockets('voice');

it('a new name is what the next press speaks under', async () => {
  await key('keydown');
  voice()[0].open();
  await key('keyup');
  expect(nameOf(voice()[0])).toBe('ann');
  act(() => l.session.rename('bea'));
  expect(voice()[0].readyState).toBe(3);
  await key('keydown');
  expect(voice().map(nameOf)).toEqual(['ann', 'bea']);
});

it('a name that changes while speaking ends that press', async () => {
  await key('keydown');
  voice()[0].open();
  act(() => l.events().message({ type: 'you', actor: 7, name: 'annb' }));
  expect(voice()[0].json().map((m) => m.type)).toEqual(['start', 'stop']);
  expect(box.querySelector('.cs-ptt.on')).toBeNull();
  await key('keyup');
  await key('keydown');
  expect(voice().map(nameOf)).toEqual(['ann', 'annb']);
});
