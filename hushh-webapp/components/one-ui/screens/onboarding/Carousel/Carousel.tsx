'use client';

import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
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
  const desktop = useSyncExternalStore<boolean | null>(
    watch,
    () => window.matchMedia(DESKTOP).matches,
    () => null,
  );
  const ride = useRef<RideHandle>(null);
  const timer = useRef<number | undefined>(undefined);
  const departing = useRef(false);
  const [arrival, setArrival] = useState<Arrival>();
  const [lap, setLap] = useState(0);
  useLayoutEffect(() => claimFixedTopSurface('light'), []);

  // A step jump or a layout change cancels the previous ride and its reset.
  useLayoutEffect(() => {
    departing.current = false;
    return () => clearTimeout(timer.current);
  }, [step, desktop]);

  // Our router owns login attribution. Keep the document capture listener
  // from following the real login link before One's exit has finished.
  const link: LinkProps = (key) => ({
    href: links[key],
    onClick: (event) => {
      if (!isPlainClick(event)) return;
      event.preventDefault();
      if (typeof key === 'number') {
        if (key === step) return;
        setArrival(ride.current?.leave(key));
        onNavigate(key, links[key]);
        return;
      }
      if (departing.current) return;
      departing.current = true;
      const finish = () => {
        onNavigate(key, links[key]);
        // A failed route change leaves an operable CTA.
        timer.current = window.setTimeout(() => {
          departing.current = false;
          setLap((count) => count + 1);
        }, AGAIN);
      };
      if (key === 'skip' || lessMotion().matches || !ride.current || !Element.prototype.getAnimations) finish();
      else ride.current.speedOff(finish);
    },
  });

  if (desktop === null) return <div className={s.blank} />;
  const Screen = desktop ? CarouselDesktop : CarouselPhone;
  return <Screen arrival={arrival} step={step} link={link} lap={lap} ride={ride} />;
}
