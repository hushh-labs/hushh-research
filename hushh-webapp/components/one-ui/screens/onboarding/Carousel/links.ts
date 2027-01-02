import type { MouseEvent } from 'react';
import type { Step } from './steps';

/** Where a key goes: one of the four screens, `skip` (Skip) or `start` (Get started). */
export type CarouselKey = Step | 'skip' | 'start';
export type CarouselLinks = Record<CarouselKey, string>;
export type Navigate = (key: CarouselKey, href: string) => void;

export type LinkProps = (key: CarouselKey) => { href: string; onClick: (e: MouseEvent<HTMLAnchorElement>) => void };

/** A click that opens a new tab or window is left to the browser. */
export const isPlainClick = (e: MouseEvent) => e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
