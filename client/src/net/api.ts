/** REST surface of codescape-server (contracts §codescape-server). */
import type { CodeNode, GraphSnapshot, QueryResult, Tier } from '../protocol';

export interface Health {
  engine: string;
  repo: string;
  revision: number;
  nodes: number;
  edges: number;
  settled: boolean;
  version: string;
  /** Absent on older servers. */
  coverage?: Coverage;
}

/** How much of the repository the graph covers, counted when the server opened it. */
export interface Coverage {
  indexed: number;
  /** Files with no extractor; ignored files, prose and images are not counted. */
  unsupported: number;
  /** `unsupported` by extension (`.gd`), or by name for files without one. */
  by_extension: Record<string, number>;
}

/** One link of a node: `in` runs from `id` to the node asked about. */
export interface Neighbour {
  id: number;
  relation: string;
  direction: 'in' | 'out';
}

export interface NodeDetail {
  node: CodeNode;
  /** The server lists at most 200, containment last. */
  neighbours: Neighbour[];
  /** All of them; absent on older servers. */
  neighbours_total?: number;
}

export interface SearchHit {
  id: number;
  label: string;
  score: number;
  kind?: string;
  path?: string | null;
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${res.status} ${res.statusText}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return (await res.json()) as T;
}

export class Api {
  /** `repo` is the scene (`?repo=`); null leaves the choice to the server (its first repository). */
  constructor(
    private readonly base: string,
    private readonly repo: string | null = null,
  ) {}

  /** Ids are interned per repository, so every request must name the same scene the sockets do. */
  private url(path: string, params: Record<string, string> = {}): string {
    const q = new URLSearchParams(params);
    if (this.repo) q.set('repo', this.repo);
    const qs = q.toString();
    return `${this.base}${path}${qs ? `?${qs}` : ''}`;
  }

  health(signal?: AbortSignal): Promise<Health> {
    return fetch(this.url('/api/health'), { signal }).then((r) => json<Health>(r));
  }

  snapshot(tier: Tier, signal?: AbortSignal): Promise<GraphSnapshot> {
    return fetch(this.url('/api/graph/snapshot', { tier }), { signal }).then((r) => json<GraphSnapshot>(r));
  }

  /** Search; accepts either `[{id,label,score}]` or `[[id, score]]` server shapes. */
  async search(q: string, limit = 20, signal?: AbortSignal): Promise<SearchHit[]> {
    const raw = await fetch(this.url('/api/graph/search', { q, limit: String(limit) }), { signal }).then((r) => json<unknown>(r));
    const list = Array.isArray(raw) ? raw : Array.isArray((raw as { results?: unknown }).results) ? (raw as { results: unknown[] }).results : [];
    return list.map((h): SearchHit => {
      if (Array.isArray(h)) return { id: Number(h[0]), score: Number(h[1] ?? 0), label: String(h[2] ?? h[0]) };
      const o = h as Partial<SearchHit> & { node?: number };
      return { id: Number(o.id ?? o.node), label: String(o.label ?? o.id), score: Number(o.score ?? 0), kind: o.kind, path: o.path };
    });
  }

  node(id: number, signal?: AbortSignal): Promise<NodeDetail> {
    return fetch(this.url(`/api/graph/node/${id}`), { signal }).then((r) => json<NodeDetail>(r));
  }

  query(text: string, signal?: AbortSignal): Promise<QueryResult> {
    return fetch(this.url('/api/graph/query'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      signal,
    }).then((r) => json<QueryResult>(r));
  }
}
