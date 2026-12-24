/** Who is here: you, under the name you choose, and everyone else with the place they are at. */
import { useEffect, useRef, useState } from 'react';
import { ago } from '../agents';
import { IDLE_FADE_MS, NAME_MAX, shownName } from '../presence';
import { actorCss } from '../scene/Presence';
import type { Session } from '../session';
import { dispatch, useCs } from '../store';

/** This browser's name, and the way to change it. */
function You({ session }: { session: Session }) {
  const name = useCs((s) => s.self);
  const [draft, setDraft] = useState<string | null>(null);
  const change = useRef<HTMLButtonElement>(null);
  const edited = useRef(false);
  // The form takes the focus with it when it goes: give it back to what opened it.
  useEffect(() => {
    if (draft !== null) edited.current = true;
    else if (edited.current) {
      edited.current = false;
      change.current?.focus();
    }
  }, [draft]);
  if (draft === null) {
    return (
      <div className="cs-you">
        <span>
          You are <bdi className="cs-you-name">{name}</bdi>
        </span>
        <button ref={change} className="cs-link" aria-label="Change your name" title="The name others see" onClick={() => setDraft(name)}>
          change
        </button>
      </div>
    );
  }
  return (
    <form
      className="cs-you"
      onSubmit={(e) => {
        e.preventDefault();
        session.rename(draft);
        setDraft(null);
      }}
    >
      <input
        className="cs-name"
        aria-label="Your name"
        value={draft}
        maxLength={NAME_MAX}
        autoFocus
        onFocus={(e) => e.target.select()}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setDraft(null);
        }}
      />
      <button type="submit" className="cs-link">
        save
      </button>
      <button type="button" className="cs-link" onClick={() => setDraft(null)}>
        cancel
      </button>
    </form>
  );
}

export function People({ session }: { session: Session }) {
  const people = useCs((s) => s.people);
  const actors = useCs((s) => s.actors);
  const self = useCs((s) => s.self);
  const follow = useCs((s) => s.follow);
  const model = useCs((s) => s.model);
  const online = useCs((s) => s.events.status === 'open');
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((k) => k + 1), 5000);
    return () => clearInterval(timer);
  }, []);
  if (session.demo) return null;
  const now = Date.now();
  // Without the server nobody can say who is here.
  const others = (online ? people : [])
    .map((id) => actors[id])
    .filter((a) => a && a.label !== self)
    .sort((a, b) => a.label.localeCompare(b.label));
  return (
    <div className="cs-panel cs-agents cs-people" aria-label="People">
      <div className="cs-section">People{online ? ` (${others.length + 1})` : ''}</div>
      <You session={session} />
      {!online && <div className="cs-small cs-dim">Not connected: who else is here is not known.</div>}
      <ul>
        {others.map((a) => {
          const i = a.focus === null ? undefined : model?.index.get(a.focus);
          const at = i === undefined ? null : model!.snapshot.nodes[i].label;
          const age = Math.max(0, now - a.lastSeenMs);
          const on = follow === a.id;
          return (
            <li key={a.id}>
              <button
                className={`cs-agent${age > IDLE_FADE_MS ? ' cs-quiet' : ''}${on ? ' cs-on' : ''}`}
                aria-pressed={on}
                title={`${shownName(a.label)}: press to follow`}
                onClick={() => dispatch({ type: 'follow', actor: on ? null : a.id })}
              >
                <span className="cs-actor-dot" style={{ background: actorCss(a.id) }} />
                <bdi className="cs-agent-name">{shownName(a.label)}</bdi>
                <span className="cs-agent-age cs-dim">{ago(age)}</span>
                <span className="cs-agent-doing">{at ? `at ${at}` : 'nothing selected'}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
