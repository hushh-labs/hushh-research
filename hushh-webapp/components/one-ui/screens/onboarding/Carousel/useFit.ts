import { useLayoutEffect, useRef } from 'react';

/** Keeps --k, the scale of the picture, in step with the size of the screen. */
export function useFit(scale: (w: number, h: number) => number) {
  const screen = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = screen.current!;
    const fit = (w: number, h: number) => box.style.setProperty('--k', scale(w, h).toFixed(4));
    if (typeof ResizeObserver === "undefined") {
      fit(box.clientWidth, box.clientHeight);
      return;
    }
    // Use the geometry measured for this paint, instead of forcing layout
    // during the tap that replaces the splash with the first story.
    const eye = new ResizeObserver(([entry]) => {
      if (entry) fit(entry.contentRect.width, entry.contentRect.height);
    });
    eye.observe(box);
    return () => eye.disconnect();
  }, [scale]);
  return screen;
}
