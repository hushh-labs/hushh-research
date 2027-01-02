import { useLayoutEffect, useRef } from 'react';
import { startFlags, type Scene } from './flags';

/** Writes the CSS variables that fit the picture to a screen of w × h. */
type Fit = (w: number, h: number, set: (name: string, value: string) => void) => void;

/** Fits the picture to the screen, and draws the rope and the flags in step with One. */
export function useSplash(fit: Fit, scene: Scene) {
  const screen = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const sprite = useRef<HTMLImageElement>(null);

  useLayoutEffect(() => {
    const box = screen.current;
    const image = sprite.current;
    const layer = canvas.current;
    if (!box || !image || !layer) return;

    const set = (name: string, value: string) => box.style.setProperty(name, value);
    fit(box.clientWidth, box.clientHeight, set);
    const flags = startFlags({ screen: box, canvas: layer, sprite: image }, scene);
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      fit(Math.round(width), Math.round(height), set);
      flags?.sync();
    });
    observer.observe(box);
    return () => {
      observer.disconnect();
      flags?.stop();
    };
  }, [fit, scene]);

  return { screen, canvas, sprite };
}
