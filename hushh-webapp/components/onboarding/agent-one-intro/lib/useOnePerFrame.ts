import { useEffect, useState } from 'react';

/**
 * Brings in heavy parts one per frame, so that no frame has to draw them all. Gives back what
 * `now` said when each part came in; a part without a moment is not there yet.
 */
export function useOnePerFrame(parts: number, now: () => number): readonly number[] {
  const [moments, setMoments] = useState<readonly number[]>([]);
  const isWaiting = moments.length < parts;

  useEffect(() => {
    if (!isWaiting) return;
    const frame = requestAnimationFrame(() => setMoments((before) => [...before, now()]));
    return () => cancelAnimationFrame(frame);
  }, [isWaiting, moments, now]);

  return moments;
}
