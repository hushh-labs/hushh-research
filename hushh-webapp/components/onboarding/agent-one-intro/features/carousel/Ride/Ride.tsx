import type { CSSProperties, Ref } from 'react';
import type { Slide } from '../../../content';
import type { Device } from '../../../device';
import { Skater } from './Skater';
import { TowLine } from './TowLine';
import motion from './motion.module.css';
import styles from './Ride.module.css';

/** How a slide was opened. After Next or Back the ride simply goes on. */
export type Way = 'new' | 'next' | 'back';

interface RideProps {
  device: Device;
  slide: Slide;
  /** The slides beside this one. Their banners fly away when you come from there. */
  before: Slide | undefined;
  after: Slide | undefined;
  way: Way;
  /** The moment of the round to start at, in seconds. */
  from: number;
  /** One rides off the screen to the right. */
  isLeaving: boolean;
  beltRef: Ref<HTMLDivElement>;
}

/**
 * One rolls slowly from left to right and tows three banners. The belt carries the same picture
 * three times, one round apart, so there is always a next one coming.
 */
export function Ride({ device, slide, before, after, way, from, isLeaving, beltRef }: RideProps) {
  return (
    <div
      className={styles.ride}
      data-way={way}
      data-leaving={isLeaving || undefined}
      style={{ '--from': from } as CSSProperties}
    >
      <div className={styles.enter}>
        <div ref={beltRef} className={`${styles.belt} ${motion.belt}`}>
          <div className={styles.copy}>
            {before && (
              <div className={`${styles.loose} ${styles.fromNext}`}>
                <TowLine device={device} banners={before.banners} isLoose />
              </div>
            )}
            {after && (
              <div className={`${styles.loose} ${styles.fromBack}`}>
                <TowLine device={device} banners={after.banners} isLoose />
              </div>
            )}
            <Skater />
            <TowLine device={device} banners={slide.banners} />
          </div>
          <div className={`${styles.copy} ${styles.oneRoundBack}`}>
            <Skater isCopy />
          </div>
          <div className={`${styles.copy} ${styles.oneRoundAhead}`} aria-hidden="true">
            {device === 'desktop' && <Skater isCopy />}
            <TowLine device={device} banners={slide.banners} isCopy />
          </div>
        </div>
      </div>
    </div>
  );
}
