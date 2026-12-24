import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceClient } from '../audio/voice';
import { FakeSocket, flush } from './live';

class FakeSource {
  static all: FakeSource[] = [];
  buffer: unknown = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stopped = false;
  constructor() {
    FakeSource.all.push(this);
  }
  connect(): void {}
  start(at: number): void {
    this.startedAt = at;
  }
  stop(): void {
    this.stopped = true;
  }
}

class FakeAudioContext {
  static made = 0;
  state = 'running';
  sampleRate = 48_000;
  currentTime = 1;
  destination = {};
  audioWorklet = { addModule: () => Promise.resolve() };
  constructor() {
    FakeAudioContext.made++;
  }
  createMediaStreamSource = () => ({ connect: () => undefined });
  createBuffer = (_c: number, n: number, rate: number) => ({ duration: n / rate, copyToChannel: () => undefined });
  createBufferSource = () => new FakeSource();
  close = () => Promise.resolve();
}

class FakeWorkletNode {
  static last: FakeWorkletNode;
  port = { onmessage: null as ((e: { data: Float32Array }) => void) | null, postMessage: () => undefined };
  constructor() {
    FakeWorkletNode.last = this;
  }
}

let grant: (() => void)[];
let track: { stop: ReturnType<typeof vi.fn> };
let client: VoiceClient;

beforeEach(() => {
  FakeSocket.all = [];
  FakeSource.all = [];
  FakeAudioContext.made = 0;
  grant = [];
  track = { stop: vi.fn() };
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(() => new Promise((res) => grant.push(() => res({ getTracks: () => [track] })))) } });
  client = new VoiceClient(() => 'ws://cs.test/ws/voice', () => '{"type":"hello"}');
});
afterEach(() => {
  client.dispose();
  vi.unstubAllGlobals();
});

/** What was sent after the introduction, which always comes first. */
const types = () => {
  const [first, ...rest] = FakeSocket.all[0].json().map((m) => m.type);
  expect(first).toBe('hello');
  return rest;
};
const pcm = () => FakeSocket.all[0].onmessage?.({ data: new ArrayBuffer(960) });
const sock = () => FakeSocket.all[0];

describe('push-to-talk', () => {
  it('a release while the microphone prompt is open takes no floor', async () => {
    const pressed = client.start();
    await flush();
    sock().open();
    client.stop();
    grant[0]();
    await pressed;
    await flush();
    expect(types()).toEqual([]);
  });

  it('a second press behind the same prompt starts once, for that press', async () => {
    void client.start();
    await flush();
    sock().open();
    client.stop();
    const again = client.start();
    await flush();
    expect(grant.length).toBe(1);
    grant[0]();
    await again;
    await flush();
    expect(types()).toEqual(['start']);
    client.stop();
    expect(types()).toEqual(['start', 'stop']);
    expect(FakeAudioContext.made).toBe(1);
  });

  it('takes the floor when the socket opens after the press is already live', async () => {
    const pressed = client.start();
    await flush();
    grant[0]();
    await pressed;
    sock().open();
    expect(types()).toEqual(['start']);
  });

  it('asks again after a refused microphone', async () => {
    const gum = navigator.mediaDevices.getUserMedia as unknown as ReturnType<typeof vi.fn>;
    gum.mockImplementationOnce(() => Promise.reject(new Error('denied')));
    await expect(client.start()).rejects.toThrow('denied');
    client.stop();
    const again = client.start();
    await flush();
    grant[0]();
    await again;
    sock().open();
    expect(types()).toEqual(['start']);
  });

  it('a new press stops queued speech and drops the rest of the old answer', async () => {
    const first = client.start();
    await flush();
    grant[0]();
    await first;
    sock().open();
    client.stop();
    sock().message({ type: 'tts_start', sample_rate: 24_000, format: 's16le' });
    pcm();
    pcm();
    expect(FakeSource.all.length).toBe(2);
    await client.start();
    expect(FakeSource.all.every((s) => s.stopped)).toBe(true);
    pcm();
    expect(FakeSource.all.length).toBe(2);
    client.stop();
    pcm();
    expect(FakeSource.all.length).toBe(2);
    // The next answer plays from now, not after the discarded one.
    sock().message({ type: 'tts_start', sample_rate: 24_000, format: 's16le' });
    pcm();
    expect(FakeSource.all.length).toBe(3);
    expect(FakeSource.all[2].startedAt).toBeCloseTo(1.02, 6);
  });

  it('releases a microphone granted after the page closed voice', async () => {
    void client.start();
    await flush();
    client.dispose();
    grant[0]();
    await flush();
    expect(track.stop).toHaveBeenCalled();
  });
});
