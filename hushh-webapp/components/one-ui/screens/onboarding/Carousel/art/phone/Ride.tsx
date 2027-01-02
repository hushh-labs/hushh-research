import { useImperativeHandle, type CSSProperties, type ReactNode } from 'react';
import s from '../../carousel.module.css';
import { PHONE, useRide, type RideProps } from '../../ride';
import { Banner, Bob, Folds, Swing, type BannerShape } from '../Banner';
import { rides } from './banners';
import { Rider } from './Rider';
import t from './track.module.css';

type Flag = {
  /** half the width of the picture */
  half: number;
  /** where the banner stands when nothing moves */
  turn: string;
  move: string;
  banner: BannerShape;
  /** the two strings to the banner in front of it */
  cords?: { x: number; top: string; bottom: string };
};
export type PhoneRide = { label: string; flags: [Flag, Flag, Flag]; bracket: string; ropeX: number; rope: string; ring: string };

const Cloth = ({ flag: { half, banner }, id, still, className, children }: { flag: Flag; id: string; still?: boolean; className?: string; children?: ReactNode }) => (
  <svg className={s.line} aria-hidden="true" viewBox={`${-half} -50 ${2 * half} 100`} style={{ left: `${-half}px`, top: '278px', width: `${2 * half}px`, height: '100px' }}>
    <defs>
      <Folds id={`${id}folds`} />
    </defs>
    {children}
    <Banner {...banner} id={id} folds={`${id}folds`} className={className} still={still} />
  </svg>
);

const string = { stroke: '#353432', strokeWidth: 1.5, strokeLinecap: 'round' } as const;

/** One and the three banners behind it. Each goes round by itself, on one shared track. */
export function Ride({ step, handle, arrival }: RideProps) {
  const { root, rider, from, last, leave, everyFrame } = useRide(step, PHONE, arrival);
  const { label, flags, bracket, ropeX, rope, ring } = rides[step];

  useImperativeHandle(handle, () => ({
    leave,
    speedOff: (done) => {
      if (root.current!.dataset.off) return; // pressed twice
      root.current!.dataset.off = 'true';
      // everything that makes the round of 24 s: One, the banners, the strings and the wheels
      const all = root.current!.getAnimations({ subtree: true }).flatMap((ride) => {
        const el = (ride.effect as KeyframeEffect | null)?.target as HTMLElement | null;
        return el && ride.effect!.getComputedTiming().duration === PHONE.loop * 1000 ? [{ ride, el, lead: 'lead' in el.dataset, was: 0 }] : [];
      });
      everyFrame((seconds) => {
        for (const one of all) {
          const now = one.ride.effect!.getComputedTiming().progress ?? 0;
          if (now < one.was) one.el.style.visibility = 'hidden'; // it came round again: it stays away
          one.was = now;
          if (one.ride.playbackRate < 12) {
            one.ride.playbackRate = 1 + 11 * Math.min(1, seconds / 0.8) ** 2;
          }
        }
        // at 0.825 of the round a banner has left the screen
        const here = all.some(({ lead, el, was }) => lead && el.style.visibility !== 'hidden' && was < 0.825);
        if (seconds < 0.9 || (here && seconds < 2.7)) return true;
        for (const { el } of all) el.style.visibility = 'hidden';
        done();
        return false;
      });
    },
  }));

  return (
    <div ref={root} role="group" aria-label={label} className={`${s.ride} ${t.ride} ${t[`step${step}`]} ${last ? t.moved : t.on}`} style={{ '--from': from } as CSSProperties}>
      {([2, 1, 0] as const).map((n) => {
        const { turn, move, cords } = flags[n];
        return (
          <div key={n} className={`${s.point} ${t[`flag${n}`]}`} style={{ rotate: turn, translate: move }} data-lead>
            {last && (
              <div className={`${s.point} ${t.loose}`}>
                <Cloth flag={rides[last].flags[n]} id={`cpOld${n}`} still />
              </div>
            )}
            <Cloth flag={flags[n]} id={`cpBanner${n}`} className={t[`k${n}`]}>
              {cords &&
                (['top', 'bottom'] as const).map((side) => (
                  <g key={side} className={t.string} transform={`translate(${cords.x} ${side === 'top' ? -24 : 24})`}>
                    <g className={t[`cord${n}${side === 'top' ? 'a' : 'b'}`]}>
                      <Swing d={cords[side]} {...string} />
                    </g>
                  </g>
                ))}
              {n === 0 && <Swing d={bracket} stroke="#353432" strokeWidth="1.5" strokeLinejoin="round" />}
            </Cloth>
            {n === 0 && (
              <div className={s.point} style={{ left: `${ropeX}px`, top: '328px' }}>
                <div className={`${s.point} ${t.rope}`}>
                  <svg className={s.line} aria-hidden="true" viewBox="-10 -40 160 160" style={{ left: '-10px', top: '-40px', width: '160px', height: '160px' }}>
                    <Swing d={rope} stroke="#1d1d1f" strokeWidth="3.2" strokeLinecap="round" />
                    <Swing d={rope} stroke="#e3be79" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="3 3.4" />
                    <Bob values={ring}>
                      <circle r="3.4" fill="none" stroke="#1d1d1f" strokeWidth="2.1" />
                    </Bob>
                  </svg>
                </div>
              </div>
            )}
          </div>
        );
      })}
      <div ref={rider} className={`${s.point} ${t.one}`} style={{ rotate: '-15deg' }} data-lead>
        <Rider />
      </div>
    </div>
  );
}
