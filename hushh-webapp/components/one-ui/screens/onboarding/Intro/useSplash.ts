import { useLayoutEffect, useRef } from 'react';
import { startFlags, type Scene } from './flags';

/** Writes the CSS variables that fit the picture to a screen of w × h. */
type Fit = (w: number, h: number, set: (name: string, value: string) => void) => void;

/** Fits the picture to the screen, and draws the rope and the flags in step with One. */
export function useSplash(fit: Fit, scene: Scene) {
  const screen = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const sprite = useRef<HTMLImageElement>(null);
  const rider = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const box = screen.current;
    const image = sprite.current;
    const layer = canvas.current;
    const board = rider.current;
    if (!box || !image || !layer || !board) return;

    const set = (name: string, value: string) => box.style.setProperty(name, value);
    const size = () => fit(box.clientWidth, box.clientHeight, set);
    size();
    const observer = new ResizeObserver(size);
    observer.observe(box);
    const stop = startFlags({ screen: box, canvas: layer, sprite: image, rider: board }, scene);
    return () => {
      observer.disconnect();
      stop();
    };
  }, [fit, scene]);

  return { screen, canvas, sprite, rider };
}
