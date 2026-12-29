import { Mascot } from '../../../components/Mascot/Mascot';
import { RIDE } from '../../../theme/colors';
import styles from './Ride.module.css';

export const SKATEBOARD_SRC = '/intro/skateboard.webp';

/** One on the skateboard, with the shadows on the ground. Its middle line is at x = 0. */
export function Skater({ isCopy = false }: { isCopy?: boolean }) {
  return (
    <div className={styles.skater} aria-hidden={isCopy || undefined}>
      <div aria-hidden="true">
        <div className={`${styles.shadow} ${styles.ground}`} />
        <div className={`${styles.shadow} ${styles.backWheel}`} />
        <div className={`${styles.shadow} ${styles.frontWheel}`} />
      </div>
      <div className={styles.bump}>
        <div className={styles.board} aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element -- exact raster asset aligned to wheel hubs */}
          <img className={styles.boardPicture} src={SKATEBOARD_SRC} alt="" />
          <Hub place="back" />
          <Hub place="front" />
        </div>
        <div className={styles.sway}>
          <div className={styles.puff}>
            <Mascot alt={isCopy ? '' : 'One on a skateboard, pulling banners behind it'} />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Marks on a wheel, so you see it turn. They turn as fast as the ground goes by. */
function Hub({ place }: { place: 'back' | 'front' }) {
  return (
    <span className={`${styles.hub} ${place === 'back' ? styles.hubBack : styles.hubFront}`}>
      <span className={styles.spin}>
        <svg viewBox="-8.5 -8.5 17 17">
          <circle
            r="5.1"
            fill="none"
            stroke={RIDE.wheelMark}
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray="6.00 4.71"
          />
          <circle r="1.4" fill={RIDE.wheelNut} />
        </svg>
      </span>
    </span>
  );
}
