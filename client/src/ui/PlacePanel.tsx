/** The chosen folder: how big it is, what it is made of, what it needs and who needs it, and who is in it. */
import { useMemo, useState } from 'react';
import { familyId } from '../agents';
import { FOREIGN_HEX, LANG_LABEL, langCss, short } from '../colours';
import { crumbs, mapLinks, mapOf, placeIndex, type MapLink } from '../map/estate';
import { ancestry, type EstateMap } from '../map/estateMap';
import { placeStats } from '../scene/mapLabels';
import { actorCss } from '../scene/Presence';
import { shownName, whoIsHere } from '../presence';
import { dispatch, useCs } from '../store';
import { LangBar } from './LangBar';

const PARTS = 8;
const LINKS = 6;

/** Way back up: every folder above, and the whole map. */
export function Crumbs({ map, at, last }: { map: EstateMap; at: number; last: boolean }) {
  const steps = crumbs(map, at);
  return (
    <nav className="cs-crumbs" aria-label="Path">
      <button className="cs-link" onClick={() => dispatch({ type: 'place', path: null, fly: true })}>
        all
      </button>
      {steps.map((c, k) => (
        <span key={c.path}>
          <span className="cs-dim">/</span>
          {last && k === steps.length - 1 ? (
            <span>{c.name}</span>
          ) : (
            <button className="cs-link" onClick={() => dispatch({ type: 'place', path: c.path, fly: true })}>
              {c.name}
            </button>
          )}
        </span>
      ))}
    </nav>
  );
}

function Linked({ title, links, end, map }: { title: string; links: MapLink[]; end: 'from' | 'to'; map: EstateMap }) {
  const [all, setAll] = useState(false);
  if (!links.length) return null;
  return (
    <>
      <div className="cs-section">
        <span>
          {title} ({links.length})
        </span>
        {links.length > LINKS && (
          <button className="cs-link" onClick={() => setAll(!all)}>
            {all ? 'show fewer' : 'show all'}
          </button>
        )}
      </div>
      <ul className="cs-links">
        {(all ? links : links.slice(0, LINKS)).map((l) => {
          const other = map.places[l[end]];
          const packages = [...new Set(l.detail.map((d) => d.slice(d.lastIndexOf(' ') + 1)))];
          return (
            <li key={l[end]}>
              <button title={l.detail.length ? l.detail.join('\n') : `${l.count} ${l.count === 1 ? 'import' : 'imports'}`} onClick={() => dispatch({ type: 'place', path: other.path, fly: true })}>
                <span>{other.path}</span>
                <span className="cs-dim">
                  <bdi>{packages.length ? packages.join(', ') : `${l.count} ${l.count === 1 ? 'import' : 'imports'}`}</bdi>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function PlacePanel() {
  const model = useCs((s) => s.model);
  const estate = useCs((s) => s.estate);
  const place = useCs((s) => s.place);
  const selection = useCs((s) => s.selection);
  const view = useCs((s) => s.view);
  const actors = useCs((s) => s.actors);
  const presence = useCs((s) => s.presence);
  const self = useCs((s) => s.self);
  const map = view === 'map' ? mapOf({ model, estate }) : null;
  const at = map ? placeIndex({ model, estate, place, selection }, map) : -1;
  const links = useMemo(() => (map && model && at >= 0 ? mapLinks(map, model, estate, at) : []), [map, model, estate, at]);
  if (!map || !model || at < 0) return null;
  const p = map.places[at];
  const parts = [
    ...p.children.map((k) => ({ key: map.places[k].path, name: `${map.places[k].name}/`, lines: map.places[k].lines, colour: map.places[k].langs.length ? langCss(map.places[k].langs[0][0]) : FOREIGN_HEX, go: () => dispatch({ type: 'place', path: map.places[k].path, fly: true }) })),
    ...p.files.map((i) => {
      const n = model.snapshot.nodes[i];
      return { key: n.path!, name: n.label, lines: n.size, colour: estate?.origins[n.id] ? FOREIGN_HEX : langCss(n.lang), go: () => dispatch({ type: 'select', id: n.id, fly: true }) };
    }),
  ].sort((a, b) => b.lines - a.lines);
  const here = whoIsHere({ actors, presence, self }, null, Date.now()).filter((w) => {
    const i = model.index.get(w.focus);
    return !w.self && i !== undefined && ancestry(map, map.placeOf[i]).includes(at);
  });
  return (
    <div className="cs-panel cs-inspector" aria-label="Folder">
      <Crumbs map={map} at={at} last />
      <div className="cs-insp-label">{p.path === '.' ? 'files at the root' : p.name}</div>
      <div className="cs-dim">{placeStats(p)}</div>
      <LangBar place={p} />
      <div className="cs-small cs-keys">
        {p.langs.slice(0, 5).map(([l, n]) => (
          <span key={l}>
            <i style={{ background: langCss(l) }} />
            {LANG_LABEL[l]} {short(n)}
          </span>
        ))}
        {p.foreignLines > 0 && (
          <span>
            <i style={{ background: FOREIGN_HEX }} />
            library or generated {short(p.foreignLines)}
          </span>
        )}
      </div>
      {here.length > 0 && (
        <>
          <div className="cs-section">Agents and people here ({here.length})</div>
          <ul className="cs-links">
            {here.map((w) => (
              <li key={w.actor.id}>
                <button onClick={() => dispatch({ type: 'select', id: w.focus, fly: true })}>
                  <span className="cs-actor-dot" style={{ background: actorCss(familyId(w.actor, actors)) }} />
                  <span>{shownName(w.actor.label)}</span>
                  <span className="cs-dim">
                    <bdi>{model.snapshot.nodes[model.index.get(w.focus)!].label}</bdi>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      <Linked title="Depends on" links={links.filter((l) => l.from === at)} end="to" map={map} />
      <Linked title="Used by" links={links.filter((l) => l.to === at)} end="from" map={map} />
      <div className="cs-section">Largest parts</div>
      <ul className="cs-links cs-parts">
        {parts.slice(0, PARTS).map((x) => (
          <li key={x.key}>
            <button onClick={x.go} title={x.key}>
              <span className="cs-part-bar" style={{ width: `${(x.lines / Math.max(1, parts[0].lines)) * 100}%`, background: x.colour }} />
              <span>{x.name}</span>
              <span className="cs-count">{short(x.lines)}</span>
            </button>
          </li>
        ))}
      </ul>
      {parts.length > PARTS && <div className="cs-dim cs-small">and {(parts.length - PARTS).toLocaleString('en-GB')} smaller</div>}
    </div>
  );
}
