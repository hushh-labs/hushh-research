import type { ScreenProps } from './CarouselPhone';
import { Keys } from './art/Keys';
import { Words } from './art/Words';
import { Backdrop } from './art/desktop/Backdrop';
import { Keyboard } from './art/desktop/Keyboard';
import { look } from './art/desktop/look';
import { Ride } from './art/desktop/Ride';
import s from './carousel.module.css';
import { useFit } from './useFit';

// The picture is drawn for a window 900 px high. A lower one gets it smaller, a very big one bigger.
const scale = (w: number, h: number) => Math.max(w / 2560, Math.min(1, h / 900), h / 1110);

export function CarouselDesktop({ step, link, lap, ride, arrival }: ScreenProps) {
  return (
    <div data-carousel-screen ref={useFit(scale)} className={`${s.screen} ${s.desktop}`}>
      <Backdrop />
      <div className={s.fit}>
        <div className={s.sky}>
          <Words step={step} look={look} />
          <Ride key={`${step}-${lap}`} handle={ride} step={step} arrival={arrival} />
        </div>
        <section className={s.keys}>
          <Keyboard blank={step === 1} />
          <Keys step={step} link={link} look={look} />
        </section>
      </div>
    </div>
  );
}
