/**
 * Fold-up repository panel, largest first: size, languages and who is there; the
 * name goes to it. In an estate scene every L0 node is a repository,
 * so the checkboxes show and hide whole repositories; in a single-repository
 * scene they do the same for its top-level directories. Hiding is a client
 * filter (`filter.hiddenRoots`): the server keeps laying everything out, so
 * re-ticking a box is instant and nothing is re-ingested.
 *
 * Below the checkboxes, the scenes the server advertised in `hello` link to
 * each one (`?repo=<label>`), the current scene highlighted.
 */
import { useMemo, useState } from 'react';
import { short } from '../colours';
import { mapOf } from '../map/estate';
import { inWords, whoIsHere } from '../presence';
import { dispatch, useCs } from '../store';
import { LangBar } from './LangBar';
import { useNow } from './useNow';

const FOLD_KEY = 'codescape.repos.folded';

function readFolded(): boolean {
  try {
    return localStorage.getItem(FOLD_KEY) === '1';
  } catch {
    return false;
  }
}

function sceneHref(label: string): string {
  const url = new URL(window.location.href);
  url.searchParams.set('repo', label);
  return url.pathname + url.search + url.hash;
}

export function Repos() {
  const model = useCs((s) => s.model);
  const hello = useCs((s) => s.hello);
  const hidden = useCs((s) => s.filter.hiddenRoots);
  const [folded, setFolded] = useState(readFolded);
  const estate = useCs((s) => s.estate);
  const view = useCs((s) => s.view);
  const place = useCs((s) => s.place);
  const actors = useCs((s) => s.actors);
  const presence = useCs((s) => s.presence);
  const me = useCs((s) => s.me);
  const now = useNow(5000);
  const map = mapOf({ model, estate });
  const rows = useMemo(() => {
    if (!model || !map) return [];
    const at = (name: string) => map.places[map.byPath.get(name) ?? -1];
    return model.roots.map((name) => ({ name, place: at(name) })).sort((a, b) => (b.place?.lines ?? 0) - (a.place?.lines ?? 0) || (a.name < b.name ? -1 : 1));
  }, [model, map]);
  if (!model || model.roots.length === 0) return null;
  const toggleFold = () => {
    const next = !folded;
    setFolded(next);
    try {
      localStorage.setItem(FOLD_KEY, next ? '1' : '0');
    } catch {
      /* private mode: the fold state is just not remembered */
    }
  };
  const setHidden = (roots: string[]) => dispatch({ type: 'filter', patch: { hiddenRoots: roots } });
  const toggle = (name: string) => setHidden(hidden.includes(name) ? hidden.filter((r) => r !== name) : [...hidden, name]);
  const shown = model.roots.length - hidden.filter((r) => model.roots.includes(r)).length;
  const most = Math.max(1, ...rows.map((r) => r.place?.lines ?? 0));
  const busy = new Map<string, string[]>();
  for (const w of whoIsHere({ actors, presence, me }, null, now)) {
    const i = model.index.get(w.focus);
    const root = i !== undefined && !w.self ? model.roots[model.root[i]] : undefined;
    if (root !== undefined) busy.set(root, [...(busy.get(root) ?? []), inWords(w.actor)]);
  }
  // One repository's top-level directories are not repositories.
  const title = estate && !estate.repositories.length ? 'Folders' : 'Repositories';
  const go = (name: string) => {
    if (view === 'map') return dispatch({ type: 'place', path: name, fly: true });
    const node = model.snapshot.nodes.find((n) => n.tier === 'l0' && (n.path ?? n.label) === name);
    if (node) dispatch({ type: 'select', id: node.id, fly: true });
  };
  const scenes = hello?.repos ?? [];
  const current = hello?.repo ?? model.snapshot.repo;
  return (
    <div className={`cs-panel cs-repos${folded ? ' cs-folded' : ''}`} aria-label="Repositories">
      <button className="cs-fold" onClick={toggleFold} aria-expanded={!folded}>
        <span>
          {title} <span className="cs-dim">{shown}/{model.roots.length}</span>
        </span>
        <span aria-hidden="true">{folded ? '▸' : '▾'}</span>
      </button>
      {!folded && (
        <>
          <div className="cs-row cs-small" style={{ marginTop: 6 }}>
            <button className="cs-link" onClick={() => setHidden([])} disabled={hidden.length === 0}>
              all
            </button>
            <button className="cs-link" onClick={() => setHidden([...model.roots])} disabled={shown === 0}>
              none
            </button>
          </div>
          <ul className="cs-repo-list">
            {rows.map(({ name, place: p }) => {
              const on = !hidden.includes(name);
              const who = busy.get(name) ?? [];
              return (
                <li key={name}>
                  <input type="checkbox" checked={on} aria-label={`show ${name}`} onChange={() => toggle(name)} />
                  <button className={place === name ? 'cs-on' : ''} disabled={!on} title={`Go to ${name}`} onClick={() => go(name)}>
                    <span className="cs-repo-name">{name === '.' ? 'files at the root' : name}</span>
                    {who.length > 0 && (
                      <span className="cs-here" title={who.join(', ')}>
                        {who.length}
                      </span>
                    )}
                    <span className="cs-count" title={p ? `${p.lines.toLocaleString('en-GB')} lines in ${p.fileCount.toLocaleString('en-GB')} files` : undefined}>
                      {p ? short(p.lines) : ''}
                    </span>
                    {p && <LangBar place={p} share={p.lines / most} />}
                  </button>
                </li>
              );
            })}
          </ul>
          {scenes.length > 1 && (
            <>
              <div className="cs-section">Scenes</div>
              <div className="cs-scenes">
                {scenes.map((label) => (
                  <a key={label} className={label === current ? 'cs-on' : ''} href={sceneHref(label)} title={`open the ${label} scene`}>
                    {label}
                  </a>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
