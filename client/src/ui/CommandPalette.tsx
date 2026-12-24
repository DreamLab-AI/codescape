/** Typed commands in the voice grammar; shows answers and numbered candidates. */
import { useEffect, useRef, useState } from 'react';
import { splitCandidate } from '../commands';
import type { Session } from '../session';
import { dispatch, useCs } from '../store';

/** How long a message about something that failed stays. */
const ERROR_MS = 8000;

export function CommandPalette({ session }: { session: Session }) {
  const [text, setText] = useState('');
  const [hist, setHist] = useState<string[]>([]);
  const [hpos, setHpos] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const query = useCs((s) => s.query);
  const asked = useCs((s) => s.asked);
  const errors = useCs((s) => s.errors);
  const lastError = errors.length ? errors[errors.length - 1] : null;
  const [dismissed, setDismissed] = useState<typeof lastError>(null);
  const showError = lastError !== dismissed ? lastError : null;
  useEffect(() => {
    if (!lastError) return;
    const timer = setTimeout(() => setDismissed(lastError), ERROR_MS);
    return () => clearTimeout(timer);
  }, [lastError]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement;
      if ((e.key === 'k' && (e.ctrlKey || e.metaKey)) || (e.key === '/' && !typing)) {
        e.preventDefault();
        input.current?.focus();
      } else if (e.key === 'Escape' && !typing) {
        // With nothing left to let go of, step back to the whole of it.
        const { selection, place } = session.store.getState();
        if (selection === null && place === null) dispatch({ type: 'camera', kind: 'overview' });
        dispatch({ type: 'select', id: null });
        dispatch({ type: 'clear_query' });
      } else if (e.key === 'Backspace' && !typing && e.altKey) {
        dispatch({ type: 'back' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [session]);

  const run = (t: string) => {
    const v = t.trim();
    if (!v) return;
    session.command(v);
    setHist((h) => [...h.filter((x) => x !== v), v].slice(-50));
    setHpos(-1);
    setText('');
  };

  return (
    <div className="cs-palette">
      <input
        ref={input}
        className="cs-input"
        value={text}
        placeholder="focus parseCommand · callers of apply_delta · help   ( / )"
        title="Ask the map: press / or Ctrl+K. Also: path from a to b"
        aria-label="Command"
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') run(text);
          else if (e.key === 'Escape') {
            setText('');
            input.current?.blur();
          } else if (e.key === 'ArrowUp' && hist.length) {
            const p = hpos < 0 ? hist.length - 1 : Math.max(0, hpos - 1);
            setHpos(p);
            setText(hist[p]);
            e.preventDefault();
          } else if (e.key === 'ArrowDown' && hpos >= 0) {
            const p = hpos + 1;
            if (p >= hist.length) {
              setHpos(-1);
              setText('');
            } else {
              setHpos(p);
              setText(hist[p]);
            }
            e.preventDefault();
          }
        }}
      />
      {(query || showError) && (
        <div className="cs-panel cs-results">
          {query && (
            <>
              <div className="cs-results-head">
                <span className="cs-mono cs-dim">{asked}</span>
                <button className="cs-x" aria-label="Dismiss" onClick={() => dispatch({ type: 'clear_query' })}>
                  ×
                </button>
              </div>
              {query.answer && <pre className="cs-answer">{query.answer}</pre>}
              {query.candidates.length > 0 && (
                <ol className="cs-candidates">
                  {query.candidates.map(([label, id], k) => {
                    const { name, detail } = splitCandidate(label);
                    return (
                      <li key={`${id}-${k}`}>
                        <button
                          onClick={() => {
                            dispatch({ type: 'select', id, fly: true });
                            dispatch({ type: 'clear_query' });
                          }}
                        >
                          <span className="cs-num">{k + 1}</span> {name}
                          {detail && <span className="cs-dim">{detail}</span>}
                        </button>
                      </li>
                    );
                  })}
                </ol>
              )}
            </>
          )}
          {showError && <div className="cs-warn" role="alert">{showError.message}</div>}
        </div>
      )}
    </div>
  );
}
