import Image from 'next/image';
import { assets } from '../../assets';
import s from '../../carousel.module.css';
import t from './track.module.css';

// One on the skateboard.
export function Rider() {
  return (
    <div style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', transformOrigin: '72.4px 526.3px', rotate: '-1.28deg' }}>
      <div style={{ position: 'absolute', left: '-219.7px', top: '64.6px', width: '447.2px', height: '447.2px' }}>
        <div aria-hidden="true">
          <div style={{ position: 'absolute', left: '80.6px', top: '449.5px', width: '278.2px', height: '22.1px', background: 'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.3) 0, rgba(63, 38, 16, 0.14) 50%, rgba(63, 38, 16, 0) 100%)' }} />
          <div style={{ position: 'absolute', left: '109.7px', top: '455.2px', width: '65px', height: '11.7px', background: 'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)' }} />
          <div style={{ position: 'absolute', left: '272.6px', top: '455.2px', width: '65px', height: '11.7px', background: 'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)' }} />
        </div>
        <div className={t.bump} style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
          <div aria-hidden="true" style={{ position: 'absolute', left: '52px', top: '354.4px', width: '338px', height: '117px' }}>
            <Image alt="" src={assets.skateboard} fill unoptimized loading="eager" style={{ width: '100%', height: '100%', display: 'block' }} />
            <span style={{ position: 'absolute', left: '21.9%', top: '66.7%', width: '22.2px', height: '22.2px', display: 'block', transform: 'scale(.985, .95)' }}>
              <span className={t.spin} style={{ position: 'absolute', inset: '0', display: 'block' }}>
                <svg viewBox="-8.5 -8.5 17 17" style={{ width: '100%', height: '100%', display: 'block' }}>
                  <circle r="5.1" fill="none" stroke="#eabe68" strokeWidth="2" strokeLinecap="round" strokeDasharray="6.00 4.71" />
                  <circle r="1.4" fill="#edd29f" />
                </svg>
              </span>
            </span>
            <span style={{ position: 'absolute', left: '70.1%', top: '69.7%', width: '22.2px', height: '22.2px', display: 'block', transform: 'scale(.985, .95)' }}>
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
  );
}
