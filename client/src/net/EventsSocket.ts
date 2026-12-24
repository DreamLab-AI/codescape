/** `/ws/events`: typed JSON ServerEvent in, ClientEvent out. */
import { parseServerEvent, type ClientEvent, type ServerEvent } from '../protocol';
import { ReconnectingSocket, type SocketStatus } from './ReconnectingSocket';

export class EventsSocket {
  private readonly sock: ReconnectingSocket;
  private readonly queue: ClientEvent[] = [];

  constructor(url: () => string, onStatus: (s: SocketStatus, attempts: number, detail?: string) => void, private readonly hello: () => ClientEvent[], onEvent: (e: ServerEvent) => void) {
    this.sock = new ReconnectingSocket(
      url,
      {
        onStatus,
        onOpen: () => {
          for (const e of this.hello()) this.sock.send(JSON.stringify(e));
          while (this.queue.length) this.sock.send(JSON.stringify(this.queue.shift()));
        },
        onMessage: (data) => {
          if (typeof data !== 'string') return;
          const e = parseServerEvent(data);
          if (e) onEvent(e);
        },
      },
      'arraybuffer',
    );
  }

  start(): void {
    this.sock.start();
  }

  stop(): void {
    this.sock.stop();
  }

  /** Send now, or queue (bounded) until the socket opens. View/focus updates replace stale queued ones. */
  send(e: ClientEvent): void {
    if (this.sock.send(JSON.stringify(e))) return;
    if (e.type === 'view' || e.type === 'focus') {
      const k = this.queue.findIndex((q) => q.type === e.type);
      if (k >= 0) this.queue.splice(k, 1);
    }
    this.queue.push(e);
    if (this.queue.length > 64) this.queue.shift();
  }
}
