/** REST surface of codescape-server (contracts §codescape-server). */
import type { CodeNode, GraphSnapshot, QueryResult, Tier } from '../protocol';
import type { AgentRecord, AgentWork } from '../work';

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
  /** Configuration files the server was not asked to list; absent from an older server. */
  configuration?: number;
}

/** Why a file is not the repository's own work. */
export type Origin = 'vendored' | 'minified' | 'generated';

/** Dependencies between two top-level directories, read from package manifests. */
export interface EstateLink {
  from: string;
  to: string;
  uses: { by: string; package: string }[];
}

/** `GET /api/graph/estate`; older servers have no such route. */
export interface Estate {
  revision: number;
  /** Top-level directories that are repositories; empty when the scene is one repository. */
  repositories: string[];
  links: EstateLink[];
  /** File node id → origin. */
  origins: Record<string, Origin>;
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

  estate(signal?: AbortSignal): Promise<Estate> {
    return fetch(this.url('/api/graph/estate'), { signal }).then((r) => json<Estate>(r));
  }

  snapshot(tier: Tier, signal?: AbortSignal): Promise<GraphSnapshot> {
    return fetch(this.url('/api/graph/snapshot', { tier }), { signal }).then((r) => json<GraphSnapshot>(r));
  }

  node(id: number, signal?: AbortSignal): Promise<NodeDetail> {
    return fetch(this.url(`/api/graph/node/${id}`), { signal }).then((r) => json<NodeDetail>(r));
  }

  /** The sessions that have worked here since the server started, the latest first. */
  agents(signal?: AbortSignal): Promise<{ agents: AgentRecord[]; dropped?: number }> {
    return fetch(this.url('/api/agents'), { signal }).then((r) => json<{ agents: AgentRecord[]; dropped?: number }>(r));
  }

  agentWork(id: number, signal?: AbortSignal): Promise<AgentWork> {
    return fetch(this.url(`/api/agents/${id}`), { signal }).then((r) => json<AgentWork>(r));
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
