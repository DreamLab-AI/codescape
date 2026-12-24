/** Top-left stats. */
import { useState } from 'react';
import { short } from '../colours';
import { mapOf } from '../map/estate';
import type { Session } from '../session';
import { useCs, type Actor } from '../store';
import { Who } from './Who';

function FloorHolder({ floor, actors }: { floor: ReturnType<typeof useFloor>; actors: Record<number, Actor> }) {
  if (floor.state === 'free') return 'free';
  if (floor.state === 'busy') return 'busy (shared ASR)';
  const holder = actors[floor.holder];
  return (
    <>
      {holder ? <Who actor={holder} /> : `#${floor.holder}`}
      {floor.queue.length ? ` +${floor.queue.length} waiting` : ''}
    </>
  );
}
const useFloor = () => useCs((s) => s.floor);

export function Hud({ session }: { session: Session }) {
  const hud = useCs((s) => s.hud);
  const model = useCs((s) => s.model);
  const hello = useCs((s) => s.hello);
  const fault = useCs((s) => s.fault);
  const floor = useFloor();
  const actors = useCs((s) => s.actors);
  const demo = useCs((s) => s.demo);
  const tier = useCs((s) => s.currentTier);
  const tierMode = useCs((s) => s.tierMode);
  const ev = useCs((s) => s.events.status);
  const pos = useCs((s) => s.positions.status);
  const estate = useCs((s) => s.estate);
  const [open, setOpen] = useState(false);
  const tops = mapOf({ model, estate })?.places.filter((p) => p.depth === 0) ?? [];
  const files = tops.reduce((n, p) => n + p.fileCount, 0);
  const lines = tops.reduce((n, p) => n + p.lines, 0);
  const nodes = model?.n ?? hello?.nodes ?? 0;
  const edges = model?.snapshot.edges.length ?? hello?.edges ?? 0;
  return (
    <div className="cs-panel cs-hud" aria-label="Status">
      <div className="cs-hud-title">
        Codescape <span className="cs-dim">{model?.snapshot.repo ?? hello?.repo ?? ''}</span>
        {session.endpoints.pagePrefix && (
          // Served through the shared VisionClaw port: the one intentional root-absolute link.
          <a className="cs-home" href="/" title="Back to VisionClaw">
            VisionClaw
          </a>
        )}
      </div>
      {fault && (
        <div className="cs-warn cs-fault" role="alert">
          {fault}
        </div>
      )}
      <div>
        {estate?.repositories.length ? `${estate.repositories.length} repositories · ` : ''}
        {files.toLocaleString('en-GB')} files · <span className="cs-nowrap">{short(lines)} lines</span>
      </div>
      {(ev !== 'open' || pos !== 'open') && !demo && (
        <div className="cs-warn cs-small" role="status">
          <span className={`cs-led ${ev === 'open' ? pos : ev}`} />
          not live: connecting to the server
        </div>
      )}
      <button className="cs-link" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'hide details' : 'details'}
      </button>
      <dl hidden={!open}>
        <dt>nodes</dt>
        <dd>{nodes.toLocaleString('en-GB')}</dd>
        <dt>edges</dt>
        <dd>{edges.toLocaleString('en-GB')}</dd>
        <dt>revision</dt>
        <dd>{model?.snapshot.revision ?? hello?.revision ?? '–'}</dd>
        <dt>engine</dt>
        <dd>
          {hello?.engine ?? '–'}
          {hud.settled ? ' · settled' : ''}
        </dd>
        <dt>fps</dt>
        <dd className={hud.fps > 0 && hud.fps < 30 ? 'cs-warn' : ''} title="Nothing is drawn while nothing moves">
          {hud.fps || 'at rest'}
        </dd>
        <dt>lag</dt>
        <dd className={hud.lag > 2 ? 'cs-warn' : ''}>
          {hud.lag} <span className="cs-dim">seq {hud.lastSeq}</span>
        </dd>
        <dt>tier</dt>
        <dd>
          {tier.toUpperCase()}
          {tierMode !== 'auto' ? ` (pinned ${tierMode.toUpperCase()})` : ''}
        </dd>
        <dt>floor</dt>
        <dd>
          <FloorHolder floor={floor} actors={actors} />
        </dd>
        <dt>links</dt>
        <dd>
          <span className={`cs-led ${ev}`} title={`events: ${ev}`} />
          <span className={`cs-led ${pos}`} title={`positions: ${pos}`} />
          <span className="cs-dim">{session.pipeline.shared ? 'shared mem' : 'main-thread decode'}</span>
        </dd>
      </dl>
      {hud.progress && (
        <div className="cs-dim">
          {hud.progress.phase} {hud.progress.done}
          {hud.progress.total ? `/${hud.progress.total}` : ''}
        </div>
      )}
      {hud.unknownRecords > 0 && <div className="cs-warn">{hud.unknownRecords} unknown ids in last frame — resyncing</div>}
    </div>
  );
}
