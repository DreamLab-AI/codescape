import { useEffect } from 'react';
import { SceneView } from './scene/Scene';
import { Session } from './session';
import { Agents } from './ui/Agents';
import { useCs } from './store';
import { Captions } from './ui/Captions';
import { CommandPalette } from './ui/CommandPalette';
import { Hud } from './ui/Hud';
import { Nothing } from './ui/Nothing';
import { People } from './ui/People';
import { Inspector } from './ui/Inspector';
import { Legend } from './ui/Legend';
import { Repos } from './ui/Repos';
import { PlacePanel } from './ui/PlacePanel';
import { PttButton } from './ui/PttButton';
import { SpacePilotButton } from './ui/SpacePilotButton';
import { Timeline } from './ui/Timeline';
import { Work } from './ui/Work';

function Connecting({ session }: { session: Session }) {
  const ev = useCs((s) => s.events);
  const pos = useCs((s) => s.positions);
  const snapErr = useCs((s) => s.snapshotError);
  return (
    <div className="cs-connecting" role="status">
      <div className="cs-spinner" />
      <h1>Connecting to {session.endpoints.label}</h1>
      <ul>
        <li>
          snapshot: <b>{snapErr ? `retrying — ${snapErr}` : 'loading'}</b>
        </li>
        <li>
          /ws/events: <b>{ev.status}</b>
          {ev.attempts > 0 ? ` (attempt ${ev.attempts})` : ''}
        </li>
        <li>
          /ws/positions: <b>{pos.status}</b>
          {pos.attempts > 0 ? ` (attempt ${pos.attempts})` : ''}
        </li>
      </ul>
      <p className="cs-dim">
        Override the server with <code>?server=http://host:4100</code> (this page's own origin, loopback when this page is itself on loopback, or a build-time allowlisted host), or run without one: <a href="?demo=1">?demo=1</a>
      </p>
      {session.endpoints.rejectedServer ? (
        <p className="cs-dim" role="alert">
          Ignored <code>?server={session.endpoints.rejectedServer}</code>: not this origin, loopback from a loopback page, or allowlisted.
        </p>
      ) : null}
    </div>
  );
}

function Shell({ session }: { session: Session }) {
  const model = useCs((s) => s.model);
  const demo = useCs((s) => s.demo);
  return (
    <div className="cs-root">
      {model ? <SceneView session={session} /> : <Connecting session={session} />}
      {model && (
        <>
          <div className="cs-side">
            <div className="cs-left">
              <Hud session={session} />
              <Agents session={session} />
              <People session={session} />
              <Repos />
            </div>
            <div className="cs-right">
              <Work session={session} />
              <Inspector session={session} />
              <PlacePanel />
              <Legend />
            </div>
          </div>
          <Nothing />
          <CommandPalette session={session} />
          <div className="cs-bottom">
            <Captions />
            <div className="cs-bottom-row">
              <Timeline />
              <SpacePilotButton />
              <PttButton session={session} />
            </div>
          </div>
          {demo && <div className="cs-demo-badge">DEMO · synthetic 5k-node graph</div>}
        </>
      )}
    </div>
  );
}

export function App({ session }: { session: Session }) {
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  return <Shell session={session} />;
}
