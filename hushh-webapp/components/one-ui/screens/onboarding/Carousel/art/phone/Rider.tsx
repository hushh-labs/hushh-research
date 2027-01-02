import Image from 'next/image';
import { assets } from '../../assets';
import s from '../../carousel.module.css';
import t from './track.module.css';

// One on the skateboard, and the knot of the rope on the board.
export function Rider() {
  return (
    <>
      <div style={{ position: 'absolute', left: '0', top: '86.9px', width: '0', height: '0' }}>
        <div style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', transformOrigin: '46.8px 359.5px', rotate: '-1.28deg' }}>
          <div style={{ position: 'absolute', left: '-142px', top: '61.2px', width: '289px', height: '289px' }}>
            <div aria-hidden="true">
              <div style={{ position: 'absolute', left: '79px', top: '290.5px', width: '126px', height: '14.3px', background: 'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.26) 0, rgba(63, 38, 16, 0.12) 50%, rgba(63, 38, 16, 0) 100%)' }} />
              <div style={{ position: 'absolute', left: '70.9px', top: '294.2px', width: '42px', height: '7.6px', background: 'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)' }} />
              <div style={{ position: 'absolute', left: '176.1px', top: '294.2px', width: '42px', height: '7.6px', background: 'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)' }} />
            </div>
            <div className={t.bump} style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
              <div aria-hidden="true" style={{ position: 'absolute', left: '33.6px', top: '229px', width: '218.4px', height: '75.6px' }}>
                <Image alt="" src={assets.skateboard} fill unoptimized loading="eager" style={{ width: '100%', height: '100%', display: 'block' }} />
                <span style={{ position: 'absolute', left: '21.9%', top: '66.7%', width: '14.3px', height: '14.3px', display: 'block', transform: 'scale(.985, .95)' }}>
                  <span className={t.spin} style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg viewBox="-8.5 -8.5 17 17" style={{ width: '100%', height: '100%', display: 'block' }}>
                      <circle r="5.1" fill="none" stroke="#eabe68" strokeWidth="2" strokeLinecap="round" strokeDasharray="6.00 4.71" />
                      <circle r="1.4" fill="#edd29f" />
                    </svg>
                  </span>
                </span>
                <span style={{ position: 'absolute', left: '70.1%', top: '69.7%', width: '14.3px', height: '14.3px', display: 'block', transform: 'scale(.985, .95)' }}>
                  <span className={t.spin} style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg viewBox="-8.5 -8.5 17 17" style={{ width: '100%', height: '100%', display: 'block' }}>
                      <circle r="5.1" fill="none" stroke="#eabe68" strokeWidth="2" strokeLinecap="round" strokeDasharray="6.00 4.71" />
                      <circle r="1.4" fill="#edd29f" />
                    </svg>
                  </span>
                </span>
              </div>
              <div className={t.lean} style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', transformOrigin: '50% 90.5%' }}>
                <div className={t.sway} style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', transformOrigin: '50% 90.5%', transform: 'skewX(-2.5deg)' }}>
                  <div className={s.puff} style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', transformOrigin: '50% 90.5%' }}>
                    <div style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                      <Image alt="One on a skateboard, pulling banners behind it" src={assets.one} fill unoptimized loading="eager" style={{ width: '100%', height: '100%', display: 'block' }} />
                      <span aria-hidden="true" style={{ position: 'absolute', left: '37.807%', top: '25.662%', width: '7.384%', height: '7.464%', borderRadius: '50%', overflow: 'hidden', display: 'block' }}>
                        <span className={s.lidLow} style={{ position: 'absolute', left: '-10%', right: '-10%', top: '100%', height: '60%', display: 'block', background: 'linear-gradient(180deg, #eb9b17, #fcc229 45%, #fcc229)', borderRadius: '50% 50% 0 0 / 14% 14% 0 0' }} />
                        <span className={s.lidUp} style={{ position: 'absolute', left: '-8%', right: '-8%', top: '-88%', height: '82%', display: 'block', background: 'radial-gradient(70% 60% at 46% 38%, #fede6d, #fccc3b 62%, #f5b222 100%)', borderBottom: '.9px solid #5a2a06', borderRadius: '0 0 50% 50% / 0 0 38% 38%', boxShadow: '0 .6px 1.2px rgba(70, 28, 0, .55)' }} />
                      </span>
                      <span aria-hidden="true" style={{ position: 'absolute', left: '56.475%', top: '25.303%', width: '7.177%', height: '7.464%', borderRadius: '50%', overflow: 'hidden', display: 'block' }}>
                        <span className={s.lidLow} style={{ position: 'absolute', left: '-10%', right: '-10%', top: '100%', height: '60%', display: 'block', background: 'linear-gradient(180deg, #e69212, #f8b721 45%, #f8b721)', borderRadius: '50% 50% 0 0 / 14% 14% 0 0' }} />
                        <span className={s.lidUp} style={{ position: 'absolute', left: '-8%', right: '-8%', top: '-88%', height: '82%', display: 'block', background: 'radial-gradient(70% 60% at 46% 38%, #fdd867, #fabf2e 62%, #f1a81b 100%)', borderBottom: '.9px solid #5a2a06', borderRadius: '0 0 50% 50% / 0 0 38% 38%', boxShadow: '0 .6px 1.2px rgba(70, 28, 0, .55)' }} />
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <svg aria-hidden="true" viewBox="-14 -14 28 32" style={{ position: 'absolute', left: '-106.5px', top: '393.4px', width: '28px', height: '32px', display: 'block', overflow: 'visible' }}>
        <g transform="scale(0.84)" fill="none" strokeLinecap="round">
          <path d="M1-6C6-4 7 5 2 9M4.5-6.5C9.5-4 10 5.5 5.5 9.5" stroke="#1d1d1f" strokeWidth="3.6" />
          <path d="M1-6C6-4 7 5 2 9M4.5-6.5C9.5-4 10 5.5 5.5 9.5" stroke="#e3be79" strokeWidth="1.6" strokeDasharray="2.4 2.6" />
          <path d="M0 0C-5 5-6 9-4 14M0 0C1 6 0 10 3 13" stroke="#1d1d1f" strokeWidth="2.6" />
          <circle r="4.2" fill="#353432" stroke="#1d1d1f" strokeWidth="1.4" />
        </g>
      </svg>
    </>
  );
}
