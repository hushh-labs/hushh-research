import type { Ref } from 'react';
import { Keys } from './art/Keys';
import { Words } from './art/Words';
import { Backdrop } from './art/phone/Backdrop';
import { Keyboard } from './art/phone/Keyboard';
import { look } from './art/phone/look';
import { Ride } from './art/phone/Ride';
import s from './carousel.module.css';
import type { LinkProps } from './links';
import type { Arrival, RideHandle } from './ride';
import type { Step } from './steps';
import { useFit } from './useFit';

export type ScreenProps = { step: Step; link: LinkProps; arrival: Arrival | undefined; lap: number; ride: Ref<RideHandle> };

// The picture is drawn for a screen 390 px wide. It gets smaller on a short phone, to leave the words their room.
const scale = (w: number, h: number) => Math.max(w / 455, Math.min(w / 390, (h - 204) / 505));

export function CarouselPhone({ step, link, lap, ride, arrival }: ScreenProps) {
  return (
    <div data-carousel-screen ref={useFit(scale)} className={`${s.screen} ${s.phone}`}>
      <Backdrop />
      <Words step={step} look={look} />
      <section className={s.fit}>
        <Keyboard blank={step === 1} />
        <Ride key={`${step}-${lap}`} handle={ride} step={step} arrival={arrival} />
        <Keys step={step} link={link} look={look} />
      </section>
    </div>
  );
}
