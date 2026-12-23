/** Test harness: a real Session over a stubbed fetch and WebSocket. */
import { vi } from 'vitest';
import type { GraphSnapshot, ServerEvent } from '../protocol';
import { Session } from '../session';

export class FakeSocket {
  static all: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = 'arraybuffer';
  sent: (string | ArrayBuffer)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(d: string | ArrayBuffer): void {
    this.sent.push(d);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Drop the connection as a server restart would. */
  drop(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: '' });
  }
  message(e: ServerEvent | Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(e) });
  }
  /** The JSON text frames sent, optionally of one type. */
  json(type?: string): Record<string, unknown>[] {
    const all = this.sent.filter((x): x is string => typeof x === 'string').map((x) => JSON.parse(x) as Record<string, unknown>);
    return type ? all.filter((m) => m.type === type) : all;
  }
}

export interface Live {
  session: Session;
  /** Every URL fetched, in order. */
  fetched: string[];
  /** Answer the oldest unanswered snapshot request. */
  landSnapshot(s: GraphSnapshot): Promise<void>;
  snapshotRequests(): number;
  events(): FakeSocket;
  sockets(kind: string): FakeSocket[];
}

/** Let promise callbacks run without advancing fake timers. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

export function live(search = '', respond?: (url: string) => unknown): Live {
  FakeSocket.all = [];
  const fetched: string[] = [];
  const waiting: ((s: GraphSnapshot) => void)[] = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('fetch', (url: string) => {
    fetched.push(url);
    const ok = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body) });
    if (url.includes('/api/graph/snapshot')) return new Promise((res) => waiting.push((s) => res(ok(s))));
    const body = respond?.(url);
    return body === undefined ? Promise.resolve({ ok: false, status: 404, statusText: 'Not Found', text: () => Promise.resolve('') }) : Promise.resolve(ok(body));
  });
  const session = new Session({ protocol: 'http:', host: 'cs.test:4100', pathname: '/', search } as Location);
  session.start();
  const sockets = (kind: string) => FakeSocket.all.filter((s) => new URL(s.url).pathname.endsWith(`/ws/${kind}`));
  return {
    session,
    fetched,
    snapshotRequests: () => fetched.filter((u) => u.includes('/api/graph/snapshot')).length,
    landSnapshot: async (s) => {
      const next = waiting.shift();
      if (!next) throw new Error('no snapshot request is waiting');
      next(s);
      await flush();
    },
    events: () => sockets('events').at(-1)!,
    sockets,
  };
}

export function hello(over: Partial<Extract<ServerEvent, { type: 'hello' }>> = {}): ServerEvent {
  return { type: 'hello', repo: 'test', epoch: 1, revision: 1, nodes: 6, edges: 8, engine: 'cpu', version: '0', ...over };
}
