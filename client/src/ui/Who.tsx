/**
 * An actor's name, and what it is. The sign, the frame and the number are drawn beside
 * the name and never taken from it: a name is a stranger's text, the kind is the
 * server's word. The name is isolated, so one written right to left moves nothing else.
 */
import { shownName, spokenKind } from '../presence';
import { actorCss } from '../colours';
import type { Actor } from '../store';
import { Icon } from './icons';

export function Who({ actor, name, colour = actor.id }: { actor: Pick<Actor, 'id' | 'label' | 'kind' | 'number'>; /** A shorter form of the label. */ name?: string; /** Whose colour it wears. */ colour?: number }) {
  const agent = actor.kind === 'agent';
  return (
    <span className={`cs-who ${agent ? 'cs-is-agent' : 'cs-is-person'}`}>
      <span className="cs-kind" style={{ color: actorCss(colour) }}>
        <Icon name={agent ? 'agent' : 'person'} size={11} />
      </span>
      <span className="cs-sr">{spokenKind(actor)} </span>
      <bdi className="cs-who-name">{name ?? shownName(actor.label)}</bdi>
      {actor.number !== undefined && (
        <span className="cs-who-number" aria-hidden="true">
          {actor.number}
        </span>
      )}
    </span>
  );
}
