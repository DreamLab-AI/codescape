/** The time, looked at again every `everyMs`: ages move and the silent leave without any event saying so. */
import { useEffect, useState } from 'react';

export function useNow(everyMs: number): number {
  const [, look] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => look((k) => k + 1), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return Date.now();
}
