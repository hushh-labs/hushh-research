import s from '../../carousel.module.css';

// Warm paper behind everything: gradients, a faint grid and a little grain.
export function Backdrop() {
  return (
    <div aria-hidden="true" style={{ position: 'absolute', inset: '0', zIndex: '-1', background: 'linear-gradient(180deg, #fbf7f1 0%, #faf6f0 45%, #fcf8f2 100%)' }}>
      <div className={s.glowLeft} style={{ position: 'absolute', inset: '0', background: 'radial-gradient(70% 78% at 10% -6%, rgba(243, 233, 216, 0.3) 0%, rgba(243, 233, 216, 0.289) 8%, rgba(243, 233, 216, 0.261) 18%, rgba(243, 233, 216, 0.219) 29%, rgba(243, 233, 216, 0.168) 41%, rgba(243, 233, 216, 0.115) 53%, rgba(243, 233, 216, 0.069) 65%, rgba(243, 233, 216, 0.035) 77%, rgba(243, 233, 216, 0.011) 89%, rgba(243, 233, 216, 0) 100%)' }} />
      <div className={s.glowRight} style={{ position: 'absolute', inset: '0', background: 'radial-gradient(70% 78% at 90% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)' }} />
      <div style={{ position: 'absolute', inset: '0', background: 'radial-gradient(500px 330px at 50% 340px, rgba(251, 235, 208, 0.42) 0%, rgba(251, 235, 208, 0.405) 8%, rgba(251, 235, 208, 0.365) 18%, rgba(251, 235, 208, 0.307) 29%, rgba(251, 235, 208, 0.235) 41%, rgba(251, 235, 208, 0.162) 53%, rgba(251, 235, 208, 0.097) 65%, rgba(251, 235, 208, 0.048) 77%, rgba(251, 235, 208, 0.015) 89%, rgba(251, 235, 208, 0) 100%)' }} />
      <div className={s.grid} style={{ position: 'absolute', inset: '0', WebkitMaskImage: 'radial-gradient(70% 62% at 50% 34%, #000 0, rgba(0, 0, 0, .7) 45%, transparent 100%)', maskImage: 'radial-gradient(70% 62% at 50% 34%, #000 0, rgba(0, 0, 0, .7) 45%, transparent 100%)' }} />
      <div className={s.grain} style={{ position: 'absolute', inset: '0', opacity: '0.1', mixBlendMode: 'multiply' }} />
    </div>
  );
}
