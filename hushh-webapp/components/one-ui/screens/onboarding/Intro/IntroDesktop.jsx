// Canvas board: "Splash, desktop" (IntroGoldDesktop). Drawn at 1440 x 900.
import { useSplash } from './useSplash';
import { desktopScene } from './scenes';
import { to } from '../../../nav';
import { src } from '../../../lib/values';
import splashFlags from '../../../assets/splash-flags.webp';
import skateboard from '../../../assets/skateboard.webp';
import oneMascot from '../../../assets/one-mascot.png';
import splashKnot from '../../../assets/splash-knot.webp';
import IntroDesktopKeyboard from './IntroDesktopKeyboard';
import IntroDesktopLettering from './IntroDesktopLettering';
import './desktop.css';

const fit = (w, h, set) => {
  const k = Math.max(w / 2560, Math.min(1, h / 900, w / 1140), Math.min(h / 1110, w / 1140));
  set('--k', k.toFixed(4));
  set('--y', Math.max(0, h - 1110 * k).toFixed(1) + 'px');
};

export default function IntroDesktop() {
  const { screen, canvas, sprite, rider } = useSplash(fit, desktopScene);
  return (
      <div className="one-ui intro-desktop">
        <main
          ref={screen}
          style={{
            width: '100%',
            minWidth: '760px',
            minHeight: 'max(540px, 100vh)',
            position: 'relative',
            isolation: 'isolate',
            overflow: 'hidden',
            background: '#faf6f0',
            color: '#1d1d1f',
            fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
            fontSize: '14px',
            lineHeight: '20px',
          }}
        >
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: '0',
              zIndex: '-1',
              background: 'linear-gradient(180deg, #fbf7f1 0%, #faf6f0 45%, #fcf8f2 100%)',
            }}
          >
            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 10% -6%, rgba(243, 233, 216, 0.3) 0%, rgba(243, 233, 216, 0.289) 8%, rgba(243, 233, 216, 0.261) 18%, rgba(243, 233, 216, 0.219) 29%, rgba(243, 233, 216, 0.168) 41%, rgba(243, 233, 216, 0.115) 53%, rgba(243, 233, 216, 0.069) 65%, rgba(243, 233, 216, 0.035) 77%, rgba(243, 233, 216, 0.011) 89%, rgba(243, 233, 216, 0) 100%)',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 90% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(500px 330px at 50% 340px, rgba(251, 235, 208, 0.42) 0%, rgba(251, 235, 208, 0.405) 8%, rgba(251, 235, 208, 0.365) 18%, rgba(251, 235, 208, 0.307) 29%, rgba(251, 235, 208, 0.235) 41%, rgba(251, 235, 208, 0.162) 53%, rgba(251, 235, 208, 0.097) 65%, rgba(251, 235, 208, 0.048) 77%, rgba(251, 235, 208, 0.015) 89%, rgba(251, 235, 208, 0) 100%)',
              }}
            />

            <div
              className="grid"
              style={{
                position: 'absolute',
                inset: '0',
                WebkitMaskImage: 'radial-gradient(70% 62% at 50% 34%, #000 0, rgba(0, 0, 0, .7) 45%, transparent 100%)',
                maskImage: 'radial-gradient(70% 62% at 50% 34%, #000 0, rgba(0, 0, 0, .7) 45%, transparent 100%)',
              }}
            />

            <div className="grain" style={{ position: 'absolute', inset: '0', opacity: '0.1', mixBlendMode: 'multiply' }} />
          </div>

          <div
            className="fit"
            style={{
              position: 'absolute',
              left: '50%',
              top: '0',
              width: '100%',
              height: '100%',
              padding: '26px 0 0',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
            }}
          >
            <div style={{ position: 'relative', width: '100%', height: '532px', flex: 'none' }}>
              <div className="words" style={{ position: 'absolute', left: '0', right: '0', top: '6px', zIndex: '1', textAlign: 'center' }}>
                <div style={{ position: 'relative', width: '228px', margin: '0 auto 12px' }}>
                  <svg
                    role="img"
                    aria-label="One"
                    viewBox="0 0 221.001 90.8301"
                    style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}
                  >
                    <IntroDesktopLettering />
                  </svg>
                </div>

                <h1
                  style={{
                    position: 'relative',
                    zIndex: '1',
                    margin: '0',
                    padding: '0',
                    lineHeight: '51.23px',
                    fontSize: '36px',
                    fontWeight: '700',
                    letterSpacing: '-0.55px',
                    color: '#1d1d1f',
                  }}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="-380 0 760 49"
                    style={{
                      position: 'absolute',
                      left: '50%',
                      top: '-16.62px',
                      width: '1052.31px',
                      height: '67.85px',
                      translate: '-50% 0',
                      zIndex: '-1',
                      display: 'block',
                      overflow: 'visible',
                    }}
                  >
                    <defs>
                      <linearGradient id="headFadeD" x1="-360" y1="0" x2="360" y2="0" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="#8c6a2b" stopOpacity="0" />
                        <stop offset=".2" stopColor="#8c6a2b" stopOpacity=".6" />
                        <stop offset=".8" stopColor="#8c6a2b" stopOpacity=".6" />
                        <stop offset="1" stopColor="#8c6a2b" stopOpacity="0" />
                      </linearGradient>
                    </defs>
                    <path
                      className="pen p1"
                      pathLength="1"
                      d="M-360 21.2L360 21.2M-360 41.2L360 41.2"
                      fill="none"
                      stroke="url(#headFadeD)"
                      strokeWidth=".6"
                    />
                    <path
                      className="pen p2"
                      pathLength="1"
                      d="M-242.1 16.2L-242.1 46.2M-186.2 16.2L-186.2 46.2M-69.9 16.2L-69.9 46.2M31.1 16.2L31.1 46.2M35.6 16.2L35.6 46.2M72 16.2L72 46.2M76.5 16.2L76.5 46.2M191 16.2L191 46.2M196 16.2L196 46.2M239.6 16.2L239.6 46.2"
                      fill="none"
                      stroke="#8c6a2b"
                      strokeWidth=".6"
                      strokeOpacity=".7"
                    />
                    <path
                      className="pen p3"
                      pathLength="1"
                      d="M-228.8 34A9.6 9.6 0 1 1 -209.6 34A9.6 9.6 0 1 1 -228.8 34M-11.1 34A9.6 9.6 0 1 1 8.1 34A9.6 9.6 0 1 1 -11.1 34M44.3 34A9.6 9.6 0 1 1 63.5 34A9.6 9.6 0 1 1 44.3 34M215.5 34A9.6 9.6 0 1 1 234.7 34A9.6 9.6 0 1 1 215.5 34M-228.9 24.4L-209.6 43.6M-228.9 43.6L-209.6 24.4M-11.1 24.4L8.2 43.6M-11.1 43.6L8.2 24.4M44.3 24.4L63.5 43.6M44.3 43.6L63.5 24.4M215.5 24.4L234.7 43.6M215.5 43.6L234.7 24.4M-70.1 46.2L-58 15.2M-50.6 46.2L-62.7 15.2"
                      fill="none"
                      stroke="#e0d9c9"
                      strokeWidth=".65"
                      strokeOpacity=".9"
                    />
                    <g className="hatch" fill="#fff8ee" stroke="#8c6a2b" strokeWidth=".6">
                      <circle cx="-242.1" cy="41.2" r="1" />
                      <circle cx="239.6" cy="41.2" r="1" />
                      <circle cx="-242.1" cy="21.2" r="1" />
                      <circle cx="239.6" cy="21.2" r="1" />
                    </g>
                  </svg>
                  <span className="draft">Your</span>{' '}
                  <span
                    className="stamp"
                    style={{
                      position: 'relative',
                      display: 'inline-block',
                      margin: '0 5.54px',
                      padding: '0 9.69px 4.15px',
                      backgroundColor: '#353432',
                      boxShadow: '0 0 0 2.08px #353432',
                      color: '#fff8ee',
                      borderRadius: '1.38px',
                      lineHeight: '41.54px',
                    }}
                  >
                    private
                    <span
                      style={{
                        position: 'absolute',
                        left: '-6.92px',
                        top: '-6.92px',
                        width: '11.08px',
                        height: '11.08px',
                        borderRadius: '1.38px',
                        background: '#fff8ee',
                        border: '2.08px solid #353432',
                      }}
                    />
                    <span
                      style={{
                        position: 'absolute',
                        right: '-6.92px',
                        top: '-6.92px',
                        width: '11.08px',
                        height: '11.08px',
                        borderRadius: '1.38px',
                        background: '#fff8ee',
                        border: '2.08px solid #353432',
                      }}
                    />
                    <span
                      style={{
                        position: 'absolute',
                        left: '-6.92px',
                        bottom: '-6.92px',
                        width: '11.08px',
                        height: '11.08px',
                        borderRadius: '1.38px',
                        background: '#fff8ee',
                        border: '2.08px solid #353432',
                      }}
                    />
                    <span
                      style={{
                        position: 'absolute',
                        right: '-6.92px',
                        bottom: '-6.92px',
                        width: '11.08px',
                        height: '11.08px',
                        borderRadius: '1.38px',
                        background: '#fff8ee',
                        border: '2.08px solid #353432',
                      }}
                    />
                  </span>{' '}
                  <span className="draft">AI agent for everyday life.</span>
                </h1>
              </div>
            </div>

            <section style={{ position: 'relative', width: '100%', flex: '1 0 auto', textAlign: 'center' }}>
              <div
                className="wind"
                role="img"
                aria-label="Three flags on one rope behind One: Find a time. Catch me up. Ask me first."
                style={{ position: 'absolute', left: '50%', top: '-398px', width: '0', height: '0', zIndex: '0', pointerEvents: 'none' }}
              >
                <canvas
                  ref={canvas}
                  aria-hidden="true"
                  style={{ position: 'absolute', left: '-1040px', top: '0', width: '1470px', height: '512px', display: 'block' }}
                />
                <img
                  ref={sprite}
                  src={src(splashFlags)}
                  alt=""
                  style={{ position: 'absolute', left: '0', top: '0', width: '1px', height: '1px', opacity: '0' }}
                />
              </div>

              <svg
                aria-hidden="true"
                viewBox="0 -640 2560 1203"
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '-640px',
                  width: '2560px',
                  height: '1203px',
                  translate: '-50% 0',
                  display: 'block',
                  pointerEvents: 'none',
                }}
              >
                <IntroDesktopKeyboard />
              </svg>

              <div
                className="grain"
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '-640px',
                  width: '2560px',
                  height: '1203px',
                  translate: '-50% 0',
                  clipPath: "path('M-40 78.2A1600 1600 0 0 0 2600 78.2L2600 1223L-40 1223Z')",
                  opacity: '.26',
                  mixBlendMode: 'multiply',
                  pointerEvents: 'none',
                }}
              />

              <div
                style={{ position: 'absolute', left: '50%', top: '-1466px', zIndex: '1', width: '0', height: '0', pointerEvents: 'none' }}
              >
                <div className="one" ref={rider} style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0' }}>
                  <div style={{ position: 'absolute', left: '0', top: '1085.2px', width: '0', height: '0' }}>
                    <div
                      style={{
                        position: 'absolute',
                        left: '0',
                        top: '0',
                        width: '0',
                        height: '0',
                        transformOrigin: '65.7px 512.5px',
                        rotate: '-1.28deg',
                      }}
                    >
                      <div style={{ position: 'absolute', left: '-220.1px', top: '55.9px', width: '447.2px', height: '447.2px' }}>
                        <div aria-hidden="true">
                          <div
                            style={{
                              position: 'absolute',
                              left: '93.8px',
                              top: '445.6px',
                              width: '252.5px',
                              height: '20.1px',
                              background:
                                'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.3) 0, rgba(63, 38, 16, 0.14) 50%, rgba(63, 38, 16, 0) 100%)',
                            }}
                          />
                          <div
                            style={{
                              position: 'absolute',
                              left: '120.2px',
                              top: '450.7px',
                              width: '59px',
                              height: '10.6px',
                              background:
                                'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                            }}
                          />
                          <div
                            style={{
                              position: 'absolute',
                              left: '268px',
                              top: '450.7px',
                              width: '59px',
                              height: '10.6px',
                              background:
                                'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                            }}
                          />
                        </div>

                        <div className="bump" style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                          <div
                            aria-hidden="true"
                            style={{ position: 'absolute', left: '67.8px', top: '359.2px', width: '306.8px', height: '106.2px' }}
                          >
                            <img alt="" src={src(skateboard)} style={{ width: '100%', height: '100%', display: 'block' }} />
                            <span
                              style={{
                                position: 'absolute',
                                left: '21.9%',
                                top: '66.7%',
                                width: '20.1px',
                                height: '20.1px',
                                display: 'block',
                                transform: 'scale(.985, .95)',
                              }}
                            >
                              <span className="spin" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                                <svg viewBox="-8.5 -8.5 17 17" style={{ width: '100%', height: '100%', display: 'block' }}>
                                  <circle
                                    r="5.1"
                                    fill="none"
                                    stroke="#eabe68"
                                    strokeWidth="2"
                                    strokeLinecap="round"
                                    strokeDasharray="6.00 4.71"
                                  />
                                  <circle r="1.4" fill="#edd29f" />
                                </svg>
                              </span>
                            </span>
                            <span
                              style={{
                                position: 'absolute',
                                left: '70.1%',
                                top: '69.7%',
                                width: '20.1px',
                                height: '20.1px',
                                display: 'block',
                                transform: 'scale(.985, .95)',
                              }}
                            >
                              <span className="spin" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                                <svg viewBox="-8.5 -8.5 17 17" style={{ width: '100%', height: '100%', display: 'block' }}>
                                  <circle
                                    r="5.1"
                                    fill="none"
                                    stroke="#eabe68"
                                    strokeWidth="2"
                                    strokeLinecap="round"
                                    strokeDasharray="6.00 4.71"
                                  />
                                  <circle r="1.4" fill="#edd29f" />
                                </svg>
                              </span>
                            </span>
                          </div>

                          <div
                            className="lean"
                            style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', transformOrigin: '50% 90.5%' }}
                          >
                            <div
                              className="sway"
                              style={{
                                position: 'absolute',
                                inset: '0',
                                width: '100%',
                                height: '100%',
                                transformOrigin: '50% 90.5%',
                                transform: 'skewX(-2.5deg)',
                              }}
                            >
                              <div
                                className="puff"
                                style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', transformOrigin: '50% 90.5%' }}
                              >
                                <div style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                                  <img
                                    alt="One on a skateboard, holding a finger to its lips, with three flags on a rope behind"
                                    src={src(oneMascot)}
                                    style={{ width: '100%', height: '100%', display: 'block' }}
                                  />

                                  <span
                                    aria-hidden="true"
                                    style={{
                                      position: 'absolute',
                                      left: '37.807%',
                                      top: '25.662%',
                                      width: '7.384%',
                                      height: '7.464%',
                                      borderRadius: '50%',
                                      overflow: 'hidden',
                                      display: 'block',
                                    }}
                                  >
                                    <span
                                      className="lid-low"
                                      style={{
                                        position: 'absolute',
                                        left: '-10%',
                                        right: '-10%',
                                        top: '100%',
                                        height: '60%',
                                        display: 'block',
                                        background: 'linear-gradient(180deg, #eb9b17, #fcc229 45%, #fcc229)',
                                        borderRadius: '50% 50% 0 0 / 14% 14% 0 0',
                                      }}
                                    />

                                    <span
                                      className="lid-up"
                                      style={{
                                        position: 'absolute',
                                        left: '-8%',
                                        right: '-8%',
                                        top: '-88%',
                                        height: '82%',
                                        display: 'block',
                                        background: 'radial-gradient(70% 60% at 46% 38%, #fede6d, #fccc3b 62%, #f5b222 100%)',
                                        borderBottom: '.9px solid #5a2a06',
                                        borderRadius: '0 0 50% 50% / 0 0 38% 38%',
                                        boxShadow: '0 .6px 1.2px rgba(70, 28, 0, .55)',
                                      }}
                                    />
                                  </span>

                                  <span
                                    aria-hidden="true"
                                    style={{
                                      position: 'absolute',
                                      left: '56.475%',
                                      top: '25.303%',
                                      width: '7.177%',
                                      height: '7.464%',
                                      borderRadius: '50%',
                                      overflow: 'hidden',
                                      display: 'block',
                                    }}
                                  >
                                    <span
                                      className="lid-low"
                                      style={{
                                        position: 'absolute',
                                        left: '-10%',
                                        right: '-10%',
                                        top: '100%',
                                        height: '60%',
                                        display: 'block',
                                        background: 'linear-gradient(180deg, #e69212, #f8b721 45%, #f8b721)',
                                        borderRadius: '50% 50% 0 0 / 14% 14% 0 0',
                                      }}
                                    />

                                    <span
                                      className="lid-up"
                                      style={{
                                        position: 'absolute',
                                        left: '-8%',
                                        right: '-8%',
                                        top: '-88%',
                                        height: '82%',
                                        display: 'block',
                                        background: 'radial-gradient(70% 60% at 46% 38%, #fdd867, #fabf2e 62%, #f1a81b 100%)',
                                        borderBottom: '.9px solid #5a2a06',
                                        borderRadius: '0 0 50% 50% / 0 0 38% 38%',
                                        boxShadow: '0 .6px 1.2px rgba(70, 28, 0, .55)',
                                      }}
                                    />
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>

                      <div
                        aria-hidden="true"
                        style={{
                          position: 'absolute',
                          left: '-144.79px',
                          top: '431.28px',
                          width: '28.80px',
                          height: '37.44px',
                          rotate: '-8deg',
                          transformOrigin: '50% 42%',
                        }}
                      >
                        <img src={src(splashKnot)} alt="" style={{ width: '100%', height: '100%', display: 'block' }} />
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <a
                className="key main"
                href={to('Carousel1')}
                style={{
                  position: 'absolute',
                  zIndex: '2',
                  left: 'calc(50% + -141px)',
                  top: '178px',
                  width: '282px',
                  height: '105px',
                  display: 'block',
                  color: '#fff8ee',
                  textDecoration: 'none',
                  fontSize: '18px',
                  fontWeight: '700',
                  lineHeight: '25.7px',
                  whiteSpace: 'nowrap',
                }}
              >
                <svg
                  aria-hidden="true"
                  viewBox="1139 178 282 105"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <defs>
                    <radialGradient id="kdctaW" gradientUnits="userSpaceOnUse" cx="1280" cy="-1455.5" r="1741">
                      <stop offset="0.98564" stopColor="#1d1d1f" />
                      <stop offset="1.00000" stopColor="#1d1d1f" />
                    </radialGradient>
                  </defs>
                  <path
                    d="M1165.7 191.8L1203.7 195.9L1241.8 197.3L1280 197.7L1318.2 197.3L1356.3 195.9L1394.3 191.8L1404.3 207.2L1408.1 270.2L1358.8 272.5L1319.4 273.8L1280 274.3L1240.6 273.8L1201.2 272.5L1151.9 270.2L1155.7 207.2Z"
                    fill="#3f2610"
                    fillOpacity="0.42"
                    stroke="#3f2610"
                    strokeOpacity="0.42"
                    strokeWidth="16.5"
                    strokeLinejoin="round"
                    style={{ filter: 'blur(7px)' }}
                  />
                  <path
                    d="M1165.7 191.8L1203.7 195.9L1241.8 197.3L1280 197.7L1318.2 197.3L1356.3 195.9L1394.3 191.8L1401.3 203.3L1405.1 263.2L1358.8 265.5L1319.4 266.8L1280 267.3L1240.6 266.8L1201.2 265.5L1154.9 263.2L1158.7 203.3Z"
                    fill="url(#kdctaW)"
                    stroke="url(#kdctaW)"
                    strokeWidth="12.1"
                    strokeLinejoin="round"
                  />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="1139 178 282 105"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M1169.5 184.3A1654 1654 0 0 0 1390.5 184.3Q1401.5 183.5 1402.3 194.5L1405.5 238.4Q1406.3 249.4 1395.3 250.1A1720 1720 0 0 1 1164.7 250.1Q1153.7 249.4 1154.5 238.4L1157.7 194.5Q1158.5 183.5 1169.5 184.3Z"
                      fill="url(#kd1mF)"
                      stroke="url(#kd1E)"
                      strokeWidth="1.4"
                      strokeOpacity="0.6"
                    />
                    <path
                      d="M1174.6 189.9A1659.2 1659.2 0 0 0 1385.4 189.9Q1395.4 189.2 1396.1 199.2L1398.4 232.8Q1399.1 242.8 1389.2 243.4A1712.9 1712.9 0 0 1 1170.8 243.4Q1160.9 242.8 1161.6 232.8L1163.9 199.2Q1164.6 189.2 1174.6 189.9Z"
                      fill="url(#kd1De)"
                    />
                  </svg>
                  <span style={{ position: 'absolute', left: '84.52px', top: '42.05px', translate: '-50% -50%', rotate: '1.92deg' }}>
                    Create
                  </span>{' '}
                  <span style={{ position: 'absolute', left: '137.6px', top: '43px', translate: '-50% -50%', rotate: '0.12deg' }}>
                    your
                  </span>{' '}
                  <span style={{ position: 'absolute', left: '179.3px', top: '42.57px', translate: '-50% -50%', rotate: '-1.3deg' }}>
                    One
                  </span>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    style={{
                      position: 'absolute',
                      left: '217.31px',
                      top: '41.27px',
                      translate: '-50% -50%',
                      rotate: '-2.59deg',
                      width: '20.6px',
                      height: '20.6px',
                      display: 'block',
                    }}
                  >
                    <path d="M4 12h15M13 5l7 7-7 7" />
                  </svg>
                </span>
              </a>

              <nav aria-label="Explore One">
                <a
                  className="key"
                  href="/research"
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + -289px)',
                    top: '161px',
                    width: '167px',
                    height: '111px',
                    display: 'block',
                    color: '#1d1d1f',
                    textDecoration: 'none',
                    fontSize: '18px',
                    fontWeight: '600',
                    lineHeight: '25.7px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="991 161 167 111"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <defs>
                      <radialGradient id="kdresearchW" gradientUnits="userSpaceOnUse" cx="1280" cy="-1458" r="1736">
                        <stop offset="0.98848" stopColor="#b8894d" />
                        <stop offset="1.00000" stopColor="#9a6f33" />
                      </radialGradient>
                    </defs>
                    <path
                      d="M1020.7 173.9L1039.7 178.8L1059.1 181.6L1078.5 184L1097.9 186.3L1117.4 188.3L1137.1 188.1L1146.1 200.8L1141.7 264.4L1112.5 262.5L1092.4 260.4L1072.3 258.1L1052.2 255.5L1032.1 252.7L1003.1 249.6L1011.7 186.6Z"
                      fill="#3f2610"
                      fillOpacity="0.3"
                      stroke="#3f2610"
                      strokeOpacity="0.3"
                      strokeWidth="13.5"
                      strokeLinejoin="round"
                      style={{ filter: 'blur(4.5px)' }}
                    />
                    <path
                      d="M1020.7 173.9L1039.7 178.8L1059.1 181.6L1078.5 184L1097.9 186.3L1117.4 188.3L1137.1 188.1L1143.1 196.9L1138.7 257.4L1112.5 255.5L1092.4 253.4L1072.3 251.1L1052.2 248.5L1032.1 245.7L1006.1 242.6L1014.7 182.7Z"
                      fill="url(#kdresearchW)"
                      stroke="url(#kdresearchW)"
                      strokeWidth="9.9"
                      strokeLinejoin="round"
                    />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="991 161 167 111"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1024.3 168.1A1654 1654 0 0 0 1134.9 181.6Q1143.9 182.4 1143.1 191.4L1139.2 239.2Q1138.4 248.2 1129.5 247.4A1720 1720 0 0 1 1013.8 233.3Q1004.9 231.9 1006.3 223L1014 175.6Q1015.4 166.7 1024.3 168.1Z"
                        fill="url(#kd1sF)"
                        stroke="url(#kd1E)"
                        strokeWidth="1.4"
                        strokeOpacity="1"
                      />
                      <path
                        d="M1028.9 174.1A1659.2 1659.2 0 0 0 1129 186.4Q1137 187.1 1136.3 195L1133.1 232.6Q1132.4 240.5 1124.4 239.8A1712.9 1712.9 0 0 1 1020.5 227.1Q1012.6 225.9 1013.8 218L1019.7 180.8Q1021 172.9 1028.9 174.1Z"
                        fill="url(#kd1Di)"
                      />
                    </svg>
                    <span style={{ position: 'absolute', left: '84.5px', top: '47.6px', translate: '-50% -50%', rotate: '7deg' }}>
                      Research
                    </span>
                  </span>
                </a>

                <a
                  className="key"
                  href="/blog"
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + -120px)',
                    top: '270px',
                    width: '240px',
                    height: '84px',
                    display: 'block',
                    color: '#1d1d1f',
                    textDecoration: 'none',
                    fontSize: '18px',
                    fontWeight: '600',
                    lineHeight: '25.7px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="1160 270 240 84"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <defs>
                      <radialGradient id="kdblogW" gradientUnits="userSpaceOnUse" cx="1280" cy="-1458" r="1812">
                        <stop offset="0.98896" stopColor="#b8894d" />
                        <stop offset="1.00000" stopColor="#9a6f33" />
                      </radialGradient>
                    </defs>
                    <path
                      d="M1182.5 282.6L1214.9 286.1L1247.5 287L1280 287.3L1312.5 287L1345.1 286.1L1377.5 282.6L1386.5 295.2L1388.8 343.9L1346.6 345.5L1313.3 346.4L1280 346.7L1246.7 346.4L1213.4 345.5L1171.2 343.9L1173.5 295.2Z"
                      fill="#3f2610"
                      fillOpacity="0.3"
                      stroke="#3f2610"
                      strokeOpacity="0.3"
                      strokeWidth="13.5"
                      strokeLinejoin="round"
                      style={{ filter: 'blur(4.5px)' }}
                    />
                    <path
                      d="M1182.5 282.6L1214.9 286.1L1247.5 287L1280 287.3L1312.5 287L1345.1 286.1L1377.5 282.6L1383.5 291.4L1385.8 336.9L1346.6 338.5L1313.3 339.4L1280 339.7L1246.7 339.4L1213.4 338.5L1174.2 336.9L1176.5 291.4Z"
                      fill="url(#kdblogW)"
                      stroke="url(#kdblogW)"
                      strokeWidth="9.9"
                      strokeLinejoin="round"
                    />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="1160 270 240 84"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1185.6 276.4A1745 1745 0 0 0 1374.4 276.4Q1383.4 275.9 1384 284.9L1385.9 317.9Q1386.4 326.8 1377.5 327.4A1796 1796 0 0 1 1182.5 327.4Q1173.6 326.8 1174.1 317.9L1176 284.9Q1176.6 275.9 1185.6 276.4Z"
                        fill="url(#kd2sF)"
                        stroke="url(#kd2E)"
                        strokeWidth="1.4"
                        strokeOpacity="1"
                      />
                      <path
                        d="M1190.7 282A1750.2 1750.2 0 0 0 1369.3 282Q1377.3 281.5 1377.7 289.5L1379 312.2Q1379.4 320.1 1371.4 320.6A1788.9 1788.9 0 0 1 1188.6 320.6Q1180.6 320.1 1181 312.2L1182.3 289.5Q1182.7 281.5 1190.7 282Z"
                        fill="url(#kd2Di)"
                      />
                    </svg>
                    <span style={{ position: 'absolute', left: '120px', top: '34.5px', translate: '-50% -50%', rotate: '-0deg' }}>
                      Blog
                    </span>
                  </span>
                </a>

                <a
                  className="key"
                  href="/developers"
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + 122px)',
                    top: '161px',
                    width: '167px',
                    height: '111px',
                    display: 'block',
                    color: '#1d1d1f',
                    textDecoration: 'none',
                    fontSize: '18px',
                    fontWeight: '600',
                    lineHeight: '25.7px',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="1402 161 167 111"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <defs>
                      <radialGradient id="kddevelopersW" gradientUnits="userSpaceOnUse" cx="1280" cy="-1458" r="1736">
                        <stop offset="0.98848" stopColor="#b8894d" />
                        <stop offset="1.00000" stopColor="#9a6f33" />
                      </radialGradient>
                    </defs>
                    <path
                      d="M1422.9 188.1L1442.6 188.3L1462.1 186.3L1481.5 184L1500.9 181.6L1520.3 178.8L1539.3 173.9L1548.3 186.6L1556.9 249.6L1527.9 252.7L1507.8 255.5L1487.7 258.1L1467.6 260.4L1447.5 262.5L1418.3 264.4L1413.9 200.8Z"
                      fill="#3f2610"
                      fillOpacity="0.3"
                      stroke="#3f2610"
                      strokeOpacity="0.3"
                      strokeWidth="13.5"
                      strokeLinejoin="round"
                      style={{ filter: 'blur(4.5px)' }}
                    />
                    <path
                      d="M1422.9 188.1L1442.6 188.3L1462.1 186.3L1481.5 184L1500.9 181.6L1520.3 178.8L1539.3 173.9L1545.3 182.7L1553.9 242.6L1527.9 245.7L1507.8 248.5L1487.7 251.1L1467.6 253.4L1447.5 255.5L1421.3 257.4L1416.9 196.9Z"
                      fill="url(#kddevelopersW)"
                      stroke="url(#kddevelopersW)"
                      strokeWidth="9.9"
                      strokeLinejoin="round"
                    />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="1402 161 167 111"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1425.1 181.6A1654 1654 0 0 0 1535.7 168.1Q1544.6 166.7 1546 175.6L1553.7 223Q1555.1 231.9 1546.2 233.3A1720 1720 0 0 1 1430.5 247.4Q1421.6 248.2 1420.8 239.2L1416.9 191.4Q1416.1 182.4 1425.1 181.6Z"
                        fill="url(#kd1sF)"
                        stroke="url(#kd1E)"
                        strokeWidth="1.4"
                        strokeOpacity="1"
                      />
                      <path
                        d="M1431 186.4A1659.2 1659.2 0 0 0 1531.1 174.1Q1539 172.9 1540.3 180.8L1546.2 218Q1547.4 225.9 1539.5 227.1A1712.9 1712.9 0 0 1 1435.6 239.8Q1427.6 240.5 1426.9 232.6L1423.7 195Q1423 187.1 1431 186.4Z"
                        fill="url(#kd1Di)"
                      />
                    </svg>
                    <span
                      style={{
                        position: 'absolute',
                        left: '82.5px',
                        top: '47.6px',
                        translate: '-50% -50%',
                        rotate: '-7deg',
                        letterSpacing: '-.02em',
                      }}
                    >
                      Developers
                    </span>
                  </span>
                </a>
              </nav>
            </section>
          </div>
        </main>
      </div>
  );
}
