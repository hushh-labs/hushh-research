'use client';

import { type KeyboardEvent, useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { claimFixedTopSurface } from '@hushh/morphy/ui/ambient-chrome';
import { CarouselDesktop } from './CarouselDesktop';
import { CarouselPhone } from './CarouselPhone';
import s from './carousel.module.css';
import { isPlainClick, type CarouselLinks, type LinkProps, type Navigate } from './links';
import { lessMotion, type Arrival, type RideHandle } from './ride';
import type { Step } from './steps';

const DESKTOP = '(min-width: 760px)'; // the desktop picture is drawn for 760 px and up
const AGAIN = 1600; // ms after Get started. If the next page did not open by then, One comes in again

const watch = (changed: () => void) => {
  const query = window.matchMedia(DESKTOP);
  query.addEventListener('change', changed);
  return () => query.removeEventListener('change', changed);
};

type Props = {
  /** Which of the four screens to show. The app owns it: a route, or a state. */
  step: Step;
  links: CarouselLinks;
  onNavigate: Navigate;
};

/** The four screens that show what One does, for a person who is not signed in. */
export function Carousel({ step, links, onNavigate }: Props) {
  const ride = useRef<RideHandle>(null);
  const timer = useRef<number | undefined>(undefined);
  const pendingExit = useRef<(() => void) | undefined>(undefined);
  const region = useRef<HTMLDivElement>(null);
  const [arrival, setArrival] = useState<Arrival>();
  const [lap, setLap] = useState(0);
  const subscribe = useCallback((changed: () => void) => watch(() => {
    // Phone and desktop have different tracks. Never replay the old handoff.
    setArrival(undefined);
    pendingExit.current?.();
    changed();
  }), []);
  const desktop = useSyncExternalStore<boolean | null>(
    subscribe,
    () => window.matchMedia(DESKTOP).matches,
    () => null,
  );
  useLayoutEffect(() => claimFixedTopSurface('light'), []);

  // Moving to another story cancels the exit, including its login callback.
  useLayoutEffect(() => {
    pendingExit.current = undefined;
    timer.current = undefined;
    return () => clearTimeout(timer.current);
  }, [step]);

  // When welcome or a resized keyboard unmounts, keep the arrow keys working.
  useLayoutEffect(() => {
    if (document.activeElement === document.body) region.current?.focus({ preventScroll: true });
  }, [desktop, step]);

  function move(next: Step) {
    if (next === step) return;
    setArrival(ride.current?.leave(next));
    onNavigate(next, links[next]);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.key === 'ArrowLeft' && step > 1) {
      event.preventDefault();
      move((step - 1) as Step);
    } else if (event.key === 'ArrowRight' && step < 4) {
      event.preventDefault();
      move((step + 1) as Step);
    }
  }

  // Our router owns login attribution. Keep the document capture listener
  // from following the real login link before One's exit has finished.
  const link: LinkProps = (key) => ({
    href: links[key],
    onClick: (event) => {
      if (!isPlainClick(event)) return;
      event.preventDefault();
      if (typeof key === 'number') return move(key);
      if (timer.current !== undefined) return;
      if (pendingExit.current) {
        if (key === 'skip') pendingExit.current();
        return;
      }
      const finish = () => {
        // Rotation and Skip can finish early, before the last animation frame.
        if (timer.current !== undefined) return;
        pendingExit.current = undefined;
        // A failed route change leaves an operable CTA.
        timer.current = window.setTimeout(() => {
          timer.current = undefined;
          setArrival(undefined);
          setLap((count) => count + 1);
        }, AGAIN);
        onNavigate(key, links[key]);
      };
      if (key === 'skip' || lessMotion().matches || !ride.current || !Element.prototype.getAnimations) {
        finish();
      } else {
        pendingExit.current = finish;
        ride.current.speedOff(finish);
      }
    },
  });

  if (desktop === null) return <div className={s.blank} />;
  const Screen = desktop ? CarouselDesktop : CarouselPhone;
  return (
    <div ref={region} role="region" aria-label="Meet Agent One" tabIndex={-1} onKeyDown={handleKeyDown}>
      <Screen arrival={arrival} step={step} link={link} lap={lap} ride={ride} />
    </div>
  );
}
