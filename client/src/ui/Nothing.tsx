/** In place of an empty map: that it is empty, and where to look. */
import { useCs } from '../store';

export function Nothing() {
  const model = useCs((s) => s.model);
  if (!model || model.tier.includes(1)) return null;
  return (
    <div className="cs-nothing" role="status">
      <h1>Nothing to map</h1>
      <p className="cs-dim">
        The server found no source files in <b>{model.snapshot.repo}</b>. Check the folder it was started with (<code>--repo</code>); files git ignores are left out.
      </p>
    </div>
  );
}
