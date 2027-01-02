import { useImperativeHandle, useState, type CSSProperties } from 'react';
import s from '../../carousel.module.css';
import { DESKTOP, useRide, type RideProps } from '../../ride';
import { Banner, Bob, Folds, Swing, type BannerShape } from '../Banner';
import { rides } from './banners';
import { Rider } from './Rider';
import t from './track.module.css';

export type DesktopRide = {
  label: string;
  /** the part of the drawing that shows (x, y, width, height), and where it stands (left, top, width, height) */
  box: number[];
  place: number[];
  banners: [BannerShape, BannerShape, BannerShape];
  /** the strings between banner 0 and 1, and between 1 and 2 */
  cords: [string, string];
  bracket: string;
  rope: string;
  ring: string;
};

/** The three banners of a screen with their strings. `still` is for the old ones, which fall off without strings. */
function Banners({ ride, id, still, label }: { ride: DesktopRide; id: string; still?: boolean; label?: string }) {
  const { box, place, banners, cords, bracket, rope, ring } = ride;
  const [left, top, width, height] = place.map((px) => `${px}px`);
  return (
    <svg className={s.line} {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })} viewBox={box.join(' ')} style={{ left, top, width, height }}>
      <defs>
        <Folds id={`${id}folds`} />
      </defs>
      {!still && (
        <>
          {cords.map((d) => (
            <Swing key={d} className={t.string} d={d} stroke="#353432" strokeWidth="1.5" strokeLinecap="round" />
          ))}
          <Swing d={bracket} stroke="#353432" strokeWidth="1.5" strokeLinejoin="round" />
          <Swing d={rope} stroke="#1d1d1f" strokeWidth="3.4" strokeLinecap="round" />
          <Swing d={rope} stroke="#e3be79" strokeWidth="1.7" strokeLinecap="round" strokeDasharray="3 3.4" />
          <g transform={banners[0].at}>
            <g transform="translate(-164.8 0)">
              <Bob values={ring}>
                <circle r="3.6" fill="none" stroke="#1d1d1f" strokeWidth="2.2" />
              </Bob>
            </g>
          </g>
          {/* the knot on the board */}
          <g transform="translate(-111.4 112.5)" fill="none" strokeLinecap="round">
            <path d="M1-6C6-4 7 5 2 9M4.5-6.5C9.5-4 10 5.5 5.5 9.5" stroke="#1d1d1f" strokeWidth="3.6" />
            <path d="M1-6C6-4 7 5 2 9M4.5-6.5C9.5-4 10 5.5 5.5 9.5" stroke="#e3be79" strokeWidth="1.6" strokeDasharray="2.4 2.6" />
            <path d="M0 0C-5 5-6 9-4 14M0 0C1 6 0 10 3 13" stroke="#1d1d1f" strokeWidth="2.6" />
            <circle r="4.2" fill="#353432" stroke="#1d1d1f" strokeWidth="1.4" />
          </g>
        </>
      )}
      {banners.map((banner, n) => (
        <Banner key={n} {...banner} id={`${id}${n}`} folds={`${id}folds`} className={still ? undefined : t[`k${n}`]} still={still} />
      ))}
    </svg>
  );
}

/** The belt carries the same picture three times, 88 degrees apart, so that the round has no gap. */
const SETS = [
  { id: 'cdMain', turn: 0, className: '' },
  { id: 'cdBehind', turn: 88, className: t.behind },
  { id: 'cdAhead', turn: -88, className: t.ahead },
];

/** One and the three banners behind it, on a belt that turns round the middle of the keyboard's circle. */
export function Ride({ step, handle, arrival }: RideProps) {
  const { root, rider, from, last, leave, everyFrame } = useRide(step, DESKTOP, arrival);
  const [off, setOff] = useState(false);
  const ride = rides[step];

  useImperativeHandle(handle, () => ({
    leave,
    speedOff: (done) => {
      if (off) return; // pressed twice
      setOff(true);
      const screen = root.current!.closest('[data-carousel-screen]')!;
      const pieces = Array.from(root.current!.querySelectorAll('img, [data-cloth]'));
      const inSight = (el: Element, b: DOMRect) => {
        const set = el.closest('[data-set]')!;
        if (set.classList.contains(t.behind!) || getComputedStyle(set).opacity === '0') return false;
        const a = el.getBoundingClientRect();
        return a.width > 0 && a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
      };
      everyFrame((seconds) => {
        if (seconds < 0.6) return true;
        if (seconds < 1.7) {
          const bounds = screen.getBoundingClientRect();
          if (pieces.some((piece) => inSight(piece, bounds))) return true;
        }
        done();
        return false;
      });
    },
  }));

  return (
    <div ref={root} className={`${s.ride} ${last ? t.moved : t.on} ${off ? t.off : ''}`} style={{ '--from': from } as CSSProperties}>
      <div className={`${s.point} ${t.enter}`}>
        <div ref={rider} className={`${s.point} ${t.belt}`} style={{ rotate: '9deg' }}>
          {SETS.map(({ id, turn, className }, n) => (
            <div key={id} className={`${s.point} ${className}`} style={{ rotate: `${turn}deg` }} aria-hidden={n > 0 || undefined} data-set>
              <div className={s.point} style={{ top: '1071px' }}>
                {n === 0 && last && (
                  <div className={t.loose}>
                    <Banners ride={rides[last]} id="cdOld" still />
                  </div>
                )}
                <Rider />
                <Banners ride={ride} id={id} label={n === 0 ? ride.label : undefined} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
