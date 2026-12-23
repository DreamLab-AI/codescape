/** Community colours (click to isolate), tier legend/override, language and test filters. */
import { useMemo } from 'react';
import { communitiesOf } from '../communities';
import { communityCss } from '../graph';
import type { Coverage } from '../net/api';
import type { Lang, Tier } from '../protocol';
import { dispatch, useCs } from '../store';

const LANG_LABEL: Partial<Record<Lang, string>> = {
  type_script: 'TypeScript', java_script: 'JavaScript', gd_script: 'GDScript', rust: 'Rust', python: 'Python', go: 'Go',
  cpp: 'C/C++', cuda: 'CUDA', shell: 'Shell', nix: 'Nix', markdown: 'Markdown', other: 'Other',
};

/** Extensions of code, listed before data files when both are missing. */
const CODE_EXT = new Set('.rs .ts .tsx .js .jsx .py .go .gd .gdshader .tscn .c .cc .cpp .h .hpp .cu .cuh .sh .bash .fish .zsh .nix .wgsl .glsl .hlsl .java .kt .swift .rb .lua .zig .proto .sql .vue .svelte'.split(' '));

/** `.gd 205, .nix 3, …`: code first, then by count. */
export function unmappedKinds(c: Coverage): [string, number][] {
  const code = (e: string) => (CODE_EXT.has(e) ? 0 : 1);
  return Object.entries(c.by_extension).sort((a, b) => code(a[0]) - code(b[0]) || b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

function Unmapped({ coverage }: { coverage: Coverage }) {
  const kinds = unmappedKinds(coverage);
  const text = (l: [string, number][]) => l.map(([e, n]) => `${e} ${n.toLocaleString()}`).join(', ');
  const rest = kinds.length - 5;
  return (
    <div className="cs-small cs-unmapped" title={`Codescape has no parser for these, so they are not in the graph.\n${text(kinds)}`}>
      {coverage.unsupported.toLocaleString()} {coverage.unsupported === 1 ? 'file' : 'files'} not mapped: {text(kinds.slice(0, 5))}
      {rest > 0 ? ` and ${rest} more ${rest === 1 ? 'kind' : 'kinds'}` : ''}
    </div>
  );
}

export function Legend() {
  const model = useCs((s) => s.model);
  const filter = useCs((s) => s.filter);
  const coverage = useCs((s) => s.coverage);
  const tierMode = useCs((s) => s.tierMode);
  const current = useCs((s) => s.currentTier);
  const communities = useMemo(() => {
    if (!model) return [];
    return [...communitiesOf(model).values()].sort((a, b) => b.size - a.size || a.id - b.id).slice(0, 24);
  }, [model]);
  if (!model) return null;
  const isolated = filter.community !== null ? (communitiesOf(model).get(filter.community) ?? { id: filter.community, name: 'an empty community' }) : null;
  const toggleLang = (l: Lang) => {
    const has = filter.langs.includes(l);
    dispatch({ type: 'filter', patch: { langs: has ? filter.langs.filter((x) => x !== l) : [...filter.langs, l] } });
  };
  return (
    <div className="cs-panel cs-legend" aria-label="Legend and filters">
      <div className="cs-section">Tier</div>
      <div className="cs-row">
        {(['auto', 'l0', 'l1', 'l2'] as const).map((t) => (
          <button key={t} className={tierMode === t ? 'cs-on' : ''} onClick={() => dispatch({ type: 'tier_mode', mode: t as 'auto' | Tier })}>
            {t === 'auto' ? `auto (${current.toUpperCase()})` : t.toUpperCase()}
          </button>
        ))}
      </div>
      <div className="cs-dim cs-small">L0 directories · L1 files · L2 symbols</div>
      <div className="cs-section">Languages</div>
      <div className="cs-row cs-wrap">
        {model.langs.map((l) => (
          <button key={l} className={filter.langs.includes(l) ? 'cs-on' : ''} onClick={() => toggleLang(l)}>
            {LANG_LABEL[l] ?? l}
          </button>
        ))}
      </div>
      {coverage && coverage.unsupported > 0 && <Unmapped coverage={coverage} />}
      <label className="cs-check">
        <input type="checkbox" checked={filter.hideTests} onChange={(e) => dispatch({ type: 'filter', patch: { hideTests: e.target.checked } })} /> hide tests
      </label>
      <div className="cs-section">
        Communities
        {filter.community !== null && (
          <button className="cs-link" onClick={() => dispatch({ type: 'filter', patch: { community: null } })}>
            show all
          </button>
        )}
      </div>
      {isolated && (
        <div className="cs-small cs-accent cs-isolated">
          only {isolated.name} <span className="cs-dim">#{isolated.id}</span>
        </div>
      )}
      <div className="cs-swatches">
        {communities.map(({ id, name, size }) => (
          <button
            key={id}
            className={`cs-swatch${filter.community === id ? ' cs-on' : ''}`}
            title={`${name}: community ${id}, ${size.toLocaleString()} nodes — click to isolate`}
            onClick={() => dispatch({ type: 'filter', patch: { community: filter.community === id ? null : id } })}
          >
            <span className="cs-swatch-colour" style={{ background: communityCss(id) }} />
            <span className="cs-swatch-name">
              <bdi>{name}</bdi>
            </span>
            <span className="cs-dim">{size.toLocaleString()}</span>
            <span className="cs-dim cs-swatch-id">#{id}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
