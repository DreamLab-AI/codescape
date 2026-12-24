/** Who is working: each session and its subagents, what each is doing, and follow. */
import { useEffect, useState } from 'react';
import { agentRows, ago, familyId, feedNotice } from '../agents';
import { inWords } from '../presence';
import { dispatch, useCs } from '../store';
import { Who } from './Who';

export function Agents() {
  const actors = useCs((s) => s.actors);
  const feed = useCs((s) => s.feed);
  const follow = useCs((s) => s.follow);
  // Ages move and the silent leave without any event saying so.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((k) => k + 1), 2000);
    return () => clearInterval(timer);
  }, []);
  const now = Date.now();
  const rows = agentRows(actors, now);
  const notice = feedNotice(feed, rows.length, now);
  if (!notice && !rows.length) return null;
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
          <li key={r.actor.id}>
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
          </li>
        ))}
      </ul>
    </div>
  );
}
