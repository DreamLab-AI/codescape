/** The two views, what the colours mean, and the filters. */
import { useMemo, useState } from 'react';
import { FOREIGN_HEX, LANG_LABEL, langCss, short } from '../colours';
import { communitiesOf } from '../communities';
import { communityCss } from '../graph';
import { currentOrigins } from '../map/estate';
import type { Coverage } from '../net/api';
import type { Lang, Tier } from '../protocol';
import { dispatch, useCs } from '../store';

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
    <div className="cs-small cs-unmapped" title={`These are not mapped: data, logs, fonts and the like, or documents, which need the server's docs option.\n${text(kinds)}`}>
      {coverage.unsupported.toLocaleString()} {coverage.unsupported === 1 ? 'file' : 'files'} not mapped: {text(kinds.slice(0, 5))}
      {rest > 0 ? ` and ${rest} more ${rest === 1 ? 'kind' : 'kinds'}` : ''}
    </div>
  );
}

export function Legend() {
  const model = useCs((s) => s.model);
  const filter = useCs((s) => s.filter);
  const coverage = useCs((s) => s.coverage);
  const view = useCs((s) => s.view);
  const colourBy = useCs((s) => s.colourBy);
  const estate = useCs((s) => s.estate);
  const [open, setOpen] = useState(false);
  const tierMode = useCs((s) => s.tierMode);
  const current = useCs((s) => s.currentTier);
  const communities = useMemo(() => {
    if (!model) return [];
    // 0 is where the server puts what no community claimed.
    return [...communitiesOf(model).values()].filter((c) => c.id !== 0).sort((a, b) => b.size - a.size || a.id - b.id).slice(0, 24);
  }, [model]);
  const languages = useMemo(() => {
    const lines = new Map<Lang, number>();
    const foreign = { files: 0, lines: 0 };
    if (!model) return { lines: [], foreign };
    const origins = currentOrigins({ model, estate });
    model.snapshot.nodes.forEach((n, i) => {
      if (n.tier !== 'l1') return;
      if (origins.has(i)) {
        foreign.files++;
        foreign.lines += n.size;
      } else lines.set(n.lang, (lines.get(n.lang) ?? 0) + n.size);
    });
    return { lines: [...lines].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)), foreign };
  }, [model, estate]);
  if (!model) return null;
  const listed = open || colourBy === 'community' || filter.community !== null;
  const isolated = filter.community !== null ? (communitiesOf(model).get(filter.community) ?? { id: filter.community, name: 'an empty community' }) : null;
  const toggleLang = (l: Lang) => {
    const has = filter.langs.includes(l);
    dispatch({ type: 'filter', patch: { langs: has ? filter.langs.filter((x) => x !== l) : [...filter.langs, l] } });
  };
  return (
    <div className="cs-panel cs-legend" aria-label="Legend and filters">
      <div className="cs-row cs-choices">
        <span className="cs-segment" role="group" aria-label="View">
          <button className={view === 'map' ? 'cs-on' : ''} aria-pressed={view === 'map'} title="Folders as discs, files as dots by length: the same every time" onClick={() => dispatch({ type: 'view', mode: 'map' })}>
            Map
          </button>
          <button className={view === 'graph' ? 'cs-on' : ''} aria-pressed={view === 'graph'} title="Files and symbols pulled together by their links, in 3D" onClick={() => dispatch({ type: 'view', mode: 'graph' })}>
            Graph
          </button>
        </span>
        <span className="cs-segment" role="group" aria-label="Colour by">
          <button className={colourBy === 'language' ? 'cs-on' : ''} aria-pressed={colourBy === 'language'} title="Colour by language" onClick={() => dispatch({ type: 'colour_by', by: 'language' })}>
            Language
          </button>
          <button className={colourBy === 'community' ? 'cs-on' : ''} aria-pressed={colourBy === 'community'} title="Colour by community: files that use one another" onClick={() => dispatch({ type: 'colour_by', by: 'community' })}>
            Community
          </button>
        </span>
      </div>
      {view === 'map' ? (
        <div className="cs-dim cs-small">Dot area is length in lines; a bright dot was just touched. Arrows point to what is depended on.</div>
      ) : (
        <>
          <div className="cs-section">Detail</div>
          <div className="cs-row">
            {(['auto', 'l0', 'l1', 'l2'] as const).map((t) => (
              <button key={t} className={tierMode === t ? 'cs-on' : ''} onClick={() => dispatch({ type: 'tier_mode', mode: t as 'auto' | Tier })}>
                {t === 'auto' ? `auto (${current.toUpperCase()})` : t.toUpperCase()}
              </button>
            ))}
          </div>
          <div className="cs-dim cs-small">L0 directories · L1 files · L2 symbols</div>
        </>
      )}
      <div className="cs-section">
        Languages
        {filter.langs.length > 0 && (
          <button className="cs-link" onClick={() => dispatch({ type: 'filter', patch: { langs: [] } })}>
            show all
          </button>
        )}
      </div>
      <div className="cs-row cs-wrap">
        {languages.lines.map(([l, n]) => (
          <button key={l} className={`cs-lang${filter.langs.includes(l) ? ' cs-on' : ''}`} title={`${LANG_LABEL[l] ?? l}: ${short(n)} lines. Press to show only this.`} onClick={() => toggleLang(l)}>
            <i style={{ background: langCss(l) }} />
            {LANG_LABEL[l] ?? l} <span className="cs-dim">{short(n)}</span>
          </button>
        ))}
      </div>
      {languages.foreign.files > 0 && (
        <label
          className="cs-check cs-foreign"
          title="Told by folder (vendor, third_party, addons, node_modules), by name (.min.js, _pb2.py), by the notice a generator leaves, or by .gitattributes. They are mapped, but shape no community."
        >
          <input type="checkbox" checked={!filter.hideForeign} onChange={(e) => dispatch({ type: 'filter', patch: { hideForeign: !e.target.checked } })} />
          <i style={{ background: FOREIGN_HEX }} />
          library and generated files <span className="cs-dim">{languages.foreign.files.toLocaleString('en-GB')}</span>
        </label>
      )}
      <label className="cs-check">
        <input type="checkbox" checked={filter.hideTests} onChange={(e) => dispatch({ type: 'filter', patch: { hideTests: e.target.checked } })} /> hide tests
      </label>
      {coverage && coverage.unsupported > 0 && <Unmapped coverage={coverage} />}
      {!!coverage?.configuration && (
        <div className="cs-small cs-unmapped" title="Their names can say what a machine or a customer is called. The server's CODESCAPE_SHOW_CONFIG_FILES setting lists them.">
          {coverage.configuration.toLocaleString('en-GB')} configuration {coverage.configuration === 1 ? 'file' : 'files'} not listed
        </div>
      )}
      <div className="cs-section">
        <button className="cs-link cs-section-fold" aria-expanded={listed} disabled={listed && !open} onClick={() => setOpen(!open)}>
          Communities ({[...communitiesOf(model).keys()].filter((c) => c !== 0).length.toLocaleString('en-GB')})
        </button>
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
      <div className="cs-swatches" hidden={!listed}>
        {listed && communities.map(({ id, name, size }) => (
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
