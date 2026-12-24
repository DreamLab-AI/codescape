/**
 * View commands: what the server echoes in `QueryResult.command` (codescape-collab
 * `Command`, typed or spoken) mapped to what this client does about it, plus a
 * small grammar of its own for when there is no server to parse (demo mode, or
 * the events socket is down).
 */
import type { Lang } from './protocol';

export type LocalCommand =
  | { kind: 'overview' }
  | { kind: 'zoom_in' }
  | { kind: 'zoom_out' }
  | { kind: 'back' }
  | { kind: 'show_all' }
  | { kind: 'hide_tests' }
  | { kind: 'show_only'; lang: Lang | null; community: number | null }
  | { kind: 'isolate'; community: number | null }
  | { kind: 'rewind'; seconds: number }
  | { kind: 'replay' }
  | { kind: 'live' }
  | { kind: 'pause' }
  | { kind: 'follow'; actor: string }
  | { kind: 'stop_following' }
  | { kind: 'pick'; n: number }
  | { kind: 'clear' }
  | { kind: 'help' };

/** Commands about this page only: the server has no such command, or acts on another list of candidates. */
export const CLIENT_ONLY: ReadonlySet<LocalCommand['kind']> = new Set<LocalCommand['kind']>(['pick', 'help', 'clear', 'pause']);

/** The server's externally tagged JSON as `[variant, payload]`, or null when it is not that. */
function typedCommand(command: string): [string, unknown] | null {
  let v: unknown;
  try {
    v = JSON.parse(command);
  } catch {
    return null;
  }
  if (typeof v === 'string') return [v, null];
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const entries = Object.entries(v);
  return entries.length === 1 ? entries[0] : null;
}

const field = (v: unknown, k: string): unknown => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The view change a server answer asks for, or null for graph queries (their nodes are the answer). */
export function viewCommandOf(command: string): LocalCommand | null {
  const t = typedCommand(command);
  if (!t) return null;
  const [variant, body] = t;
  switch (variant) {
    case 'overview':
    case 'zoom_in':
    case 'zoom_out':
    case 'back':
    case 'show_all':
    case 'hide_tests':
    case 'replay':
    case 'live':
    case 'stop_following':
      return { kind: variant };
    case 'show_only':
      return { kind: 'show_only', lang: (field(body, 'lang') as Lang | null | undefined) ?? null, community: num(field(body, 'community')) };
    case 'isolate_community':
      return { kind: 'isolate', community: num(body) };
    case 'rewind': {
      const seconds = num(field(body, 'seconds'));
      return seconds === null ? null : { kind: 'rewind', seconds };
    }
    case 'follow': {
      const actor = field(body, 'actor');
      return typeof actor === 'string' ? { kind: 'follow', actor } : null;
    }
    default:
      return null;
  }
}

/** Whether an answer tells what an agent did, which the page can show in full. */
export function tellsWork(command: string): boolean {
  return typedCommand(command)?.[0] === 'what_did';
}

function targetText(t: unknown): string {
  if (t === 'this') return 'this';
  const n = num(field(t, 'candidate'));
  if (n !== null) return `number ${n}`;
  const name = field(t, 'name');
  return typeof name === 'string' ? name : '';
}

/** A server command in words, for an answer whose utterance this page did not see. */
export function describeCommand(command: string): string {
  const t = typedCommand(command);
  if (!t) return '';
  const [variant, body] = t;
  const words = variant.replace(/_/g, ' ');
  switch (variant) {
    case 'focus':
    case 'explain':
      return `${words} ${targetText(body)}`;
    case 'callers':
    case 'callees':
      return `${words} of ${targetText(field(body, 'target'))}`;
    case 'affected':
      return `affected by ${targetText(field(body, 'target'))}`;
    case 'path':
      return `path from ${targetText(field(body, 'from'))} to ${targetText(field(body, 'to'))}`;
    case 'show_only': {
      const community = num(field(body, 'community'));
      return ['show only', String(field(body, 'lang') ?? '').replace(/_/g, ' '), community === null ? '' : `community ${community}`].filter(Boolean).join(' ');
    }
    case 'isolate_community':
      return num(body) === null ? 'isolate' : `isolate community ${num(body)}`;
    case 'rewind':
      return `rewind ${num(field(body, 'seconds')) ?? ''} seconds`;
    case 'follow':
      return `follow ${String(field(body, 'actor') ?? '')}`;
    case 'ask':
      return `ask ${String(field(body, 'actor') ?? '')} to ${String(field(body, 'task') ?? '')}`;
    case 'what_did':
      return `what did ${String(field(body, 'actor') ?? 'everyone')} do`;
    case 'what_is_doing':
      return `what is ${String(field(body, 'actor') ?? 'everyone')} doing`;
    default:
      return words;
  }
}

const NUMBER_WORDS: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, ninety: 90,
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5,
};

const LANGS: Record<string, Lang> = {
  rust: 'rust', rs: 'rust', typescript: 'type_script', ts: 'type_script', javascript: 'java_script', js: 'java_script',
  python: 'python', py: 'python', go: 'go', golang: 'go', gdscript: 'gd_script', godot: 'gd_script', cpp: 'cpp', 'c++': 'cpp',
  cuda: 'cuda', shell: 'shell', bash: 'shell', nix: 'nix', markdown: 'markdown', docs: 'markdown',
};

export function langFromWord(w: string): Lang | null {
  return LANGS[w.toLowerCase()] ?? null;
}

/** Lower-case, strip fillers and punctuation, number words → digits (mirrors `normalise_spoken`). */
export function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[?!,]/g, ' ')
    .replace(/\b(um+|uh+|please|can you|could you|would you|just|hey codescape)\b/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w in NUMBER_WORDS ? String(NUMBER_WORDS[w]) : w))
    .join(' ')
    .trim();
}

export function parseLocalCommand(raw: string): LocalCommand | null {
  const t = normalise(raw);
  if (!t) return null;
  if (/^(overview|zoom out all the way|show everything|reset view|home)$/.test(t)) return { kind: 'overview' };
  if (/^zoom in$/.test(t)) return { kind: 'zoom_in' };
  if (/^zoom out$/.test(t)) return { kind: 'zoom_out' };
  if (/^(back|go back|previous)$/.test(t)) return { kind: 'back' };
  if (/^(show all|clear filters?|reset filters?)$/.test(t)) return { kind: 'show_all' };
  if (/^hide tests?$/.test(t)) return { kind: 'hide_tests' };
  if (/^(clear|clear selection|deselect|escape)$/.test(t)) return { kind: 'clear' };
  if (/^(help|\?)$/.test(t)) return { kind: 'help' };
  let m = /^(?:number|pick|option|choose) (\d+)$/.exec(t) ?? /^(\d+)$/.exec(t);
  if (m) return { kind: 'pick', n: Number(m[1]) };
  m = /^show only (.+)$/.exec(t);
  if (m) {
    const c = /^community (\d+)$/.exec(m[1]);
    if (c) return { kind: 'show_only', lang: null, community: Number(c[1]) };
    const lang = langFromWord(m[1].replace(/ (code|files)$/, ''));
    if (lang) return { kind: 'show_only', lang, community: null };
    return null;
  }
  m = /^isolate(?: community)?(?: (\d+))?$/.exec(t);
  if (m) return { kind: 'isolate', community: m[1] !== undefined ? Number(m[1]) : null };
  m = /^(?:rewind|go back) (\d+)\s*(s|sec|secs|seconds?|m|min|mins|minutes?)?$/.exec(t);
  if (m) {
    const unit = m[2] ?? 's';
    return { kind: 'rewind', seconds: Number(m[1]) * (unit.startsWith('m') ? 60 : 1) };
  }
  if (/^replay$/.test(t)) return { kind: 'replay' };
  if (/^(live|go live|resume)$/.test(t)) return { kind: 'live' };
  if (/^(pause|freeze)$/.test(t)) return { kind: 'pause' };
  if (/^(stop following|unfollow)$/.test(t)) return { kind: 'stop_following' };
  m = /^follow (.+)$/.exec(t);
  if (m) return { kind: 'follow', actor: m[1] };
  return null;
}

/**
 * A locally parsed command in words the server's grammar reads the same way. The
 * two grammars differ in shorthand (`isolate 3`, `rewind 30s`, a bare `rewind 30`),
 * so sending what was typed could lose the command or change its meaning.
 * `phrases.json`, written by the server's tests, holds the server's reading of these.
 */
export function serverPhrase(c: LocalCommand): string {
  switch (c.kind) {
    case 'show_only':
      return c.lang ? `show only ${c.lang.replace(/_/g, ' ')}` : `show only community ${c.community}`;
    case 'isolate':
      return c.community === null ? 'isolate' : `isolate community ${c.community}`;
    case 'rewind':
      return `rewind ${c.seconds} seconds`;
    case 'follow':
      return `follow ${c.actor}`;
    case 'pick':
      return `number ${c.n}`;
    default:
      return c.kind.replace(/_/g, ' ');
  }
}

export const HELP_TEXT = [
  'focus <name> · find <name> · explain <name>',
  'callers of <name> [depth N] · callees of <name> · affected by <name>',
  'path from <a> to <b> · number N (pick a candidate)',
  'show only rust|typescript|… · show only community N · isolate [N] · hide tests · show all',
  'zoom in · zoom out · overview · back · clear',
  'rewind 30 seconds · replay · pause · live',
  'what is claude doing · what did claude do · follow <actor> · stop following · ask <actor> to <task>',
].join('\n');

/**
 * Split a server-formatted candidate label (`name — path:line`) at the first
 * ` — ` so the name can stay prominent and the location be dimmed.
 * Labels without the separator come back whole with an empty `detail`.
 */
export function splitCandidate(label: string): { name: string; detail: string } {
  const sep = ' \u2014 ';
  const i = label.indexOf(sep);
  return i < 0 ? { name: label, detail: '' } : { name: label.slice(0, i), detail: label.slice(i) };
}
