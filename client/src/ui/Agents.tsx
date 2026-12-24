/** Who is working: each session and its subagents, what each is doing, follow, and what each did, also of those gone. */
import { useEffect, useState } from 'react';
import { agentRows, ago, familyId, feedNotice } from '../agents';
import { inWords } from '../presence';
import type { Session } from '../session';
import { dispatch, useCs } from '../store';
import { howMuch, type AgentRecord } from '../work';
import { useNow } from './useNow';
import { Who } from './Who';

/** Opens and closes what an agent did. */
function WorkButton({ id, label }: { id: number; label: string }) {
  const shown = useCs((s) => s.work?.actor === id);
  return (
    <button className={`cs-history${shown ? ' cs-on' : ''}`} aria-pressed={shown} aria-label={`What ${label} did`} title="The files it read and changed" onClick={() => dispatch({ type: 'work', actor: shown ? null : id })}>
      history
    </button>
  );
}

/** How often the list of those gone is asked for again while it is open. */
const EARLIER_MS = 10_000;

/** The sessions that are no longer here; the server knows them back to its start. */
function Earlier({ session, here, now }: { session: Session; here: ReadonlySet<number>; now: number }) {
  const open = useCs((s) => s.earlier);
  const boot = useCs((s) => s.hello?.boot);
  const shown = useCs((s) => s.work?.actor ?? null);
  const [list, setList] = useState<AgentRecord[] | string | null>(null);
  const [dropped, setDropped] = useState(0);
  useEffect(() => {
    if (!open) return;
    let gone = false;
    const look = () =>
      session.api.agents().then(
        (r) => {
          if (gone) return;
          setList(r.agents);
          setDropped(r.dropped ?? 0);
        },
        (e: unknown) => !gone && setList(String(e instanceof Error ? e.message : e)),
      );
    setList(null);
    look();
    const timer = setInterval(look, EARLIER_MS);
    return () => {
      gone = true;
      clearInterval(timer);
    };
  }, [open, session, boot]);
  const rows = Array.isArray(list) ? list.filter((a) => !here.has(a.id)) : [];
  return (
    <>
      <button className="cs-link cs-earlier" aria-expanded={open} onClick={() => dispatch({ type: 'earlier', open: !open })}>
        {open ? 'hide' : 'show'} agents that have gone
      </button>
      {open && (
        <>
          {list === null && <div className="cs-dim cs-small">Asking the server…</div>}
          {typeof list === 'string' && (
            <div className="cs-small cs-warn" role="status">
              The server did not list them: {list}
            </div>
          )}
          {Array.isArray(list) && !rows.length && !dropped && <div className="cs-dim cs-small">None since the server started.</div>}
          <ul aria-label="Agents that have gone">
            {rows.map((a) => (
              <li key={a.id}>
                <button className={`cs-agent cs-quiet${shown === a.id ? ' cs-on' : ''}`} aria-pressed={shown === a.id} title={`What ${a.label} did`} onClick={() => dispatch({ type: 'work', actor: shown === a.id ? null : a.id })}>
                  <Who actor={{ id: a.id, label: a.label, kind: 'agent' }} />
                  <span className="cs-agent-age cs-dim">{ago(Math.max(0, now - a.to_ms))}</span>
                  <span className="cs-agent-doing">{howMuch(a)}</span>
                </button>
              </li>
            ))}
          </ul>
          {dropped > 0 && Array.isArray(list) && <div className="cs-dim cs-small">{dropped.toLocaleString('en-GB')} before them {dropped === 1 ? 'is' : 'are'} no longer kept.</div>}
        </>
      )}
    </>
  );
}

export function Agents({ session }: { session: Session }) {
  const actors = useCs((s) => s.actors);
  const feed = useCs((s) => s.feed);
  const follow = useCs((s) => s.follow);
  const now = useNow(2000);
  const model = useCs((s) => s.model);
  const rows = agentRows(actors, now, (node) => model?.index.has(node) ?? false);
  const notice = feedNotice(feed, rows.length, now);
  if (!notice && !rows.length) return null;
  // The demo has no server to ask.
  const recorded = !session.demo && !!feed?.on && feed.lastMs !== null;
  return (
    <div className="cs-panel cs-agents" aria-label="Agents">
      <div className="cs-section">
        Agents{rows.length ? ` (${rows.length})` : ''}
        {follow !== null && (
          <button className="cs-link" onClick={() => dispatch({ type: 'follow', actor: null })}>
            stop following
          </button>
        )}
      </div>
      {notice && (
        <div className="cs-small cs-warn" role="status">
          {notice}
        </div>
      )}
      <ul>
        {rows.map((r) => (
          <li key={r.actor.id} className="cs-agent-row">
            <button
              className={`cs-agent${r.depth ? ' cs-sub' : ''}${r.quiet ? ' cs-quiet' : ''}${follow === r.actor.id ? ' cs-on' : ''}`}
              aria-pressed={follow === r.actor.id}
              title={`${inWords(r.actor)}: press to follow`}
              onClick={() => dispatch({ type: 'follow', actor: follow === r.actor.id ? null : r.actor.id })}
            >
              <Who actor={r.actor} name={r.name} colour={familyId(r.actor, actors)} />
              <span className="cs-agent-age cs-dim">{ago(r.age)}</span>
              <span className="cs-agent-doing">
                {r.doing}
                {r.file ? ` ${r.file}` : ''}
              </span>
            </button>
            {recorded && <WorkButton id={r.actor.id} label={r.actor.label} />}
          </li>
        ))}
      </ul>
      {recorded && <Earlier session={session} here={new Set(rows.map((r) => r.actor.id))} now={now} />}
    </div>
  );
}
