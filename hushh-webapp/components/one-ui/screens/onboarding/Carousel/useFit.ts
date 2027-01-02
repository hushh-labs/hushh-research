import { useLayoutEffect, useRef } from 'react';

/** Keeps --k, the scale of the picture, in step with the size of the screen. */
export function useFit(scale: (w: number, h: number) => number) {
  const screen = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = screen.current!;
    const fit = () => box.style.setProperty('--k', scale(box.clientWidth, box.clientHeight).toFixed(4));
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const eye = new ResizeObserver(fit);
    eye.observe(box);
    return () => eye.disconnect();
  }, [scale]);
  return screen;
}
