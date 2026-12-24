/** The selected node: what and where it is, and what it is linked to, each link a step away. */
import { useEffect, useMemo, useState } from 'react';
import { LANG_LABEL, ORIGIN_LABEL, short } from '../colours';
import { communitiesOf } from '../communities';
import { copyText, fileGroups, linkGroups, modelNeighbours, type LinkGroup } from '../inspect';
import { currentOrigins, mapOf } from '../map/estate';
import type { NodeDetail } from '../net/api';
import { kindName } from '../protocol';
import type { Session } from '../session';
import { shownName } from '../presence';
import { dispatch, useCs } from '../store';
import { Crumbs } from './PlacePanel';

/** Rows shown before "show all". */
const SHORT = 8;

function Links({ group }: { group: LinkGroup }) {
  const model = useCs((s) => s.model);
  const [all, setAll] = useState(false);
  if (!model) return null;
  const ids = all ? group.ids : group.ids.slice(0, SHORT);
  return (
    <>
      <div className="cs-section">
        <span>
          {group.title}
          {group.title === 'Inside' ? '' : ` (${group.ids.length})`}
        </span>
        {group.ids.length > SHORT && (
          <button className="cs-link" onClick={() => setAll(!all)}>
            {all ? 'show fewer' : 'show all'}
          </button>
        )}
      </div>
      <ul className="cs-links">
        {ids.map((id) => {
          const n = model.snapshot.nodes[model.index.get(id)!];
          return (
            <li key={id}>
              <button title={n.path ?? undefined} onClick={() => dispatch({ type: 'select', id, fly: true })}>
                <span>{n.label}</span>
                {n.path && n.path !== n.label && (
                  <span className="cs-dim">
                    <bdi>{n.path.endsWith(`/${n.label}`) ? n.path.slice(0, -n.label.length - 1) : n.path}</bdi>
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function Inspector({ session }: { session: Session }) {
  const model = useCs((s) => s.model);
  const sel = useCs((s) => s.selection);
  const follow = useCs((s) => s.follow);
  const view = useCs((s) => s.view);
  const estate = useCs((s) => s.estate);
  const actors = useCs((s) => s.actors);
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [copied, setCopied] = useState<{ id: number; ok: boolean } | null>(null);

  useEffect(() => {
    if (sel === null || session.demo) return;
    const ctl = new AbortController();
    session.api
      .node(sel, ctl.signal)
      .then((d) => {
        if (!ctl.signal.aborted) setDetail(d);
      })
      .catch(() => undefined); // the loaded graph's own links stand in
    return () => ctl.abort();
  }, [session, sel, model]);

  const served = detail && detail.node.id === sel ? detail : null;
  const groups = useMemo(() => {
    if (!model || sel === null) return [];
    const i = model.index.get(sel);
    if (i !== undefined && model.tier[i] === 1) return fileGroups(model, i);
    return linkGroups(model, sel, served?.neighbours ?? modelNeighbours(model, sel));
  }, [model, sel, served]);
  if (!model || sel === null) return null;
  const i = model.index.get(sel);
  if (i === undefined) return null;
  const map = view === 'map' ? mapOf({ model, estate }) : null;
  // A directory is a place on the map, with a panel of its own.
  if (map && model.tier[i] === 0 && map.placeOf[i] >= 0) return null;
  const origin = currentOrigins({ model, estate }).get(i);
  const n = model.snapshot.nodes[i];
  const degree = model.adjStart[i + 1] - model.adjStart[i];
  const community = communitiesOf(model).get(n.community);
  const hidden = model.tier[i] !== 1 && served?.neighbours_total !== undefined ? served.neighbours_total - served.neighbours.length : 0;
  const where = n.path && (n.span ? `${n.path}:${n.span.start_line}` : n.path);
  return (
    <div className="cs-panel cs-inspector" aria-label="Selection">
      {map && map.placeOf[i] >= 0 && <Crumbs map={map} at={map.placeOf[i]} last={false} />}
      <div className="cs-insp-label">{n.label}</div>
      <div className="cs-dim">
        {kindName(n.kind)} · {LANG_LABEL[n.lang] ?? n.lang}
        {n.tier === 'l1' ? ` · ${short(n.size)} lines` : ''}
        {origin && <span className="cs-origin">{ORIGIN_LABEL[origin]}</span>}
      </div>
      {where && (
        <div className="cs-mono cs-insp-path">
          <span>
            {n.path}
            {n.span ? `:${n.span.start_line}-${n.span.end_line}` : ''}
          </span>
          <button className="cs-link" title={`Copy ${where}`} onClick={() => void copyText(where).then((ok) => setCopied({ id: sel, ok }))}>
            {copied?.id !== sel ? 'copy' : copied.ok ? 'copied' : 'copy failed'}
          </button>
        </div>
      )}
      <div className="cs-dim">
        {n.community === 0 ? 'in no community' : community ? `${community.name} (community ${n.community})` : `community ${n.community}`} · {degree} links · importance {n.importance.toFixed(2)}
      </div>
      {follow !== null && <div className="cs-accent">following {shownName(actors[follow]?.label ?? String(follow))}</div>}
      {groups.map((g) => (
        <Links key={`${sel}-${g.title}`} group={g} />
      ))}
      {hidden > 0 && <div className="cs-dim cs-small">{hidden.toLocaleString()} further links are not listed.</div>}
    </div>
  );
}
