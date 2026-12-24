/** Lines by language as one bar: what is written here in colour, what is not in grey. */
import { FOREIGN_HEX, LANG_LABEL, langCss, short } from '../colours';
import type { Place } from '../map/estateMap';

export function LangBar({ place, share = 1 }: { place: Place; share?: number }) {
  const total = Math.max(1, place.lines);
  const parts: [string, number, string][] = place.langs.map(([l, n]) => [LANG_LABEL[l], n, langCss(l)]);
  if (place.foreignLines) parts.push(['library or generated', place.foreignLines, FOREIGN_HEX]);
  return (
    <span className="cs-bar" title={parts.map(([name, n]) => `${name} ${short(n)}`).join(', ')}>
      <span style={{ width: `${Math.max(2, share * 100)}%` }}>
        {parts.map(([name, n, css]) => (
          <span key={name} style={{ width: `${(n / total) * 100}%`, background: css }} />
        ))}
      </span>
    </span>
  );
}
