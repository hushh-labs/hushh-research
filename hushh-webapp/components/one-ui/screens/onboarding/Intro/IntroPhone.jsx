// Canvas board: "Splash, phone" (IntroGoldPhone). Drawn at 390 x 844.
import { useSplash } from './useSplash';
import { phoneScene } from './scenes';
import { to } from '../../../nav';
import { src } from '../../../lib/values';
import splashFlags from '../../../assets/splash-flags.webp';
import skateboard from '../../../assets/skateboard.webp';
import oneMascot from '../../../assets/one-mascot.png';
import splashKnot from '../../../assets/splash-knot.webp';
import IntroPhoneLettering from './IntroPhoneLettering';
import KeyBlogPhone from '../../../art/KeyBlogPhone';
import KeyCreatePhone from '../../../art/KeyCreatePhone';
import KeyDevelopersPhone from '../../../art/KeyDevelopersPhone';
import KeyResearchPhone from '../../../art/KeyResearchPhone';
import KeyboardSplashPhone from '../../../art/KeyboardSplashPhone';
import './phone.css';

const fit = (w, h, set) => {
  const k = Math.max(w / 455, Math.min(w / 390, (h - 246) / 582));
  const room = h - 582 * k - 30;
  const words = Math.max(0.68, Math.min(1, room / 207));
  set('--k', k.toFixed(4));
  set('--h', words.toFixed(4));
  set('--t', Math.max(28, Math.min(64, (room - 207 * words) * 1.5 + 26)).toFixed(1) + 'px');
};

export default function IntroPhone() {
  const { screen, canvas, sprite, rider } = useSplash(fit, phoneScene);
  return (
      <div className="one-ui intro-phone">
        <main
          className="screen"
          ref={screen}
          style={{
            width: '100%',
            padding: '0',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'flex-start',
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
                  'radial-gradient(112% 68% at 0% -6%, rgba(243, 233, 216, 0.3) 0%, rgba(243, 233, 216, 0.289) 8%, rgba(243, 233, 216, 0.261) 18%, rgba(243, 233, 216, 0.219) 29%, rgba(243, 233, 216, 0.168) 41%, rgba(243, 233, 216, 0.115) 53%, rgba(243, 233, 216, 0.069) 65%, rgba(243, 233, 216, 0.035) 77%, rgba(243, 233, 216, 0.011) 89%, rgba(243, 233, 216, 0) 100%)',
                animation: 'breathe--intro-phone 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(112% 68% at 100% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--intro-phone 10s ease-in-out 2.4s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(66% 31% at 50% 34.5%, rgba(251, 235, 208, 0.42) 0%, rgba(251, 235, 208, 0.405) 8%, rgba(251, 235, 208, 0.365) 18%, rgba(251, 235, 208, 0.307) 29%, rgba(251, 235, 208, 0.235) 41%, rgba(251, 235, 208, 0.162) 53%, rgba(251, 235, 208, 0.097) 65%, rgba(251, 235, 208, 0.048) 77%, rgba(251, 235, 208, 0.015) 89%, rgba(251, 235, 208, 0) 100%)',
              }}
            />

            <div
              className="grid"
              style={{
                position: 'absolute',
                inset: '0',
                WebkitMaskImage: 'radial-gradient(92% 50% at 50% 33%, #000 0, rgba(0, 0, 0, .7) 45%, transparent 100%)',
                maskImage: 'radial-gradient(92% 50% at 50% 33%, #000 0, rgba(0, 0, 0, .7) 45%, transparent 100%)',
              }}
            />

            <div className="grain" style={{ position: 'absolute', inset: '0', opacity: '0.1', mixBlendMode: 'multiply' }} />
          </div>

          <div className="words" style={{ position: 'absolute', left: '0', right: '0', top: '64px', zIndex: '1', textAlign: 'center' }}>
            <div style={{ position: 'relative', width: '216px', margin: '0 auto 32px' }}>
              <svg
                role="img"
                aria-label="One"
                viewBox="0 0 221.001 90.8301"
                style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}
              >
                <IntroPhoneLettering />
              </svg>
            </div>

            <h1
              style={{
                position: 'relative',
                zIndex: '1',
                margin: '0',
                padding: '1.42px 0 4.27px',
                lineHeight: '34.15px',
                fontSize: '24px',
                fontWeight: '700',
                letterSpacing: '-.37px',
                color: '#1d1d1f',
              }}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 390 86"
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '-9.65px',
                  marginLeft: '-180px',
                  width: '360px',
                  height: '79.38px',
                  zIndex: '-1',
                  display: 'block',
                  overflow: 'visible',
                }}
              >
                <path
                  className="pen p1"
                  pathLength="1"
                  d="M30 21.2L360 21.2M30 41.2L360 41.2M30 58.2L360 58.2M30 78.2L360 78.2"
                  fill="none"
                  stroke="#8c6a2b"
                  strokeWidth=".6"
                  strokeOpacity=".6"
                />
                <path
                  className="pen p2"
                  pathLength="1"
                  d="M58.2 16.2L58.2 46.2M114.2 16.2L114.2 46.2M230.5 16.2L230.5 46.2M331.4 16.2L331.4 46.2M91.8 53.2L91.8 83.2M128.1 53.2L128.1 83.2M132.6 53.2L132.6 83.2M247.1 53.2L247.1 83.2M252.2 53.2L252.2 83.2M295.8 53.2L295.8 83.2"
                  fill="none"
                  stroke="#8c6a2b"
                  strokeWidth=".6"
                  strokeOpacity=".7"
                />
                <path
                  className="pen p3"
                  pathLength="1"
                  d="M71.5 34A9.6 9.6 0 1 1 90.7 34A9.6 9.6 0 1 1 71.5 34M289.3 34A9.6 9.6 0 1 1 308.5 34A9.6 9.6 0 1 1 289.3 34M100.4 71A9.6 9.6 0 1 1 119.6 71A9.6 9.6 0 1 1 100.4 71M271.6 71A9.6 9.6 0 1 1 290.9 71A9.6 9.6 0 1 1 271.6 71M71.5 24.4L90.7 43.6M71.5 43.6L90.7 24.4M289.2 24.4L308.5 43.6M289.2 43.6L308.5 24.4M100.4 61.4L119.7 80.6M100.4 80.6L119.7 61.4M271.6 61.4L290.9 80.6M271.6 80.6L290.9 61.4M230.2 46.2L242.3 15.2M249.7 46.2L237.6 15.2"
                  fill="none"
                  stroke="#e0d9c9"
                  strokeWidth=".65"
                  strokeOpacity=".9"
                />
                <g className="hatch" fill="#fff8ee" stroke="#8c6a2b" strokeWidth=".6">
                  <circle cx="58.2" cy="41.2" r="1" />
                  <circle cx="331.4" cy="41.2" r="1" />
                  <circle cx="58.2" cy="21.2" r="1" />
                  <circle cx="331.4" cy="21.2" r="1" />
                  <circle cx="91.8" cy="78.2" r="1" />
                  <circle cx="295.8" cy="78.2" r="1" />
                  <circle cx="91.8" cy="58.2" r="1" />
                  <circle cx="295.8" cy="58.2" r="1" />
                </g>
              </svg>
              <span className="draft">Your</span>{' '}
              <span
                className="stamp"
                style={{
                  position: 'relative',
                  display: 'inline-block',
                  margin: '0 3.69px',
                  padding: '0 6.46px 2.77px',
                  backgroundColor: '#353432',
                  boxShadow: '0 0 0 1.5px #353432',
                  color: '#fff8ee',
                  borderRadius: '1px',
                  lineHeight: '27.69px',
                }}
              >
                private
                <span
                  style={{
                    position: 'absolute',
                    left: '-5px',
                    top: '-5px',
                    width: '8px',
                    height: '8px',
                    borderRadius: '1px',
                    background: '#fff8ee',
                    border: '1.5px solid #353432',
                  }}
                />
                <span
                  style={{
                    position: 'absolute',
                    right: '-5px',
                    top: '-5px',
                    width: '8px',
                    height: '8px',
                    borderRadius: '1px',
                    background: '#fff8ee',
                    border: '1.5px solid #353432',
                  }}
                />
                <span
                  style={{
                    position: 'absolute',
                    left: '-5px',
                    bottom: '-5px',
                    width: '8px',
                    height: '8px',
                    borderRadius: '1px',
                    background: '#fff8ee',
                    border: '1.5px solid #353432',
                  }}
                />
                <span
                  style={{
                    position: 'absolute',
                    right: '-5px',
                    bottom: '-5px',
                    width: '8px',
                    height: '8px',
                    borderRadius: '1px',
                    background: '#fff8ee',
                    border: '1.5px solid #353432',
                  }}
                />
              </span>{' '}
              <span className="draft">AI agent</span>
              <br />
              <span className="draft">for everyday life.</span>
            </h1>
          </div>

          <section
            className="fit"
            style={{
              position: 'absolute',
              left: '50%',
              bottom: '0',
              width: '390px',
              height: '376px',
              marginLeft: '-195px',
              textAlign: 'center',
            }}
          >
            <div
              className="wind"
              role="img"
              aria-label="Three flags on one rope behind One: Find a time. Catch me up. Ask me first."
              style={{ position: 'absolute', left: '50%', top: '-222px', width: '0', height: '0', zIndex: '0', pointerEvents: 'none' }}
            >
              <canvas
                ref={canvas}
                aria-hidden="true"
                style={{ position: 'absolute', left: '-300px', top: '0', width: '550px', height: '418px', display: 'block' }}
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
              viewBox="0 -140 460 516"
              style={{
                position: 'absolute',
                left: '50%',
                top: '-140px',
                width: '460px',
                height: '516px',
                translate: '-50% 0',
                display: 'block',
                pointerEvents: 'none',
              }}
            >
              <KeyboardSplashPhone />
            </svg>

            <div
              className="grain"
              aria-hidden="true"
              style={{
                position: 'absolute',
                left: '50%',
                top: '-140px',
                width: '460px',
                height: '516px',
                translate: '-50% 0',
                clipPath: "path('M-60 240.1A450 450 0 0 0 520 240.1L520 536L-60 536Z')",
                opacity: '.26',
                mixBlendMode: 'multiply',
                pointerEvents: 'none',
              }}
            />

            <div style={{ position: 'absolute', left: '50%', top: '-244px', zIndex: '1', width: '0', height: '0', pointerEvents: 'none' }}>
              <div className="one" ref={rider} style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0' }}>
                <div style={{ position: 'absolute', left: '0', top: '165.1px', width: '0', height: '0' }}>
                  <div
                    style={{
                      position: 'absolute',
                      left: '0',
                      top: '0',
                      width: '0',
                      height: '0',
                      transformOrigin: '36.7px 282.4px',
                      rotate: '-1.28deg',
                    }}
                  >
                    <div style={{ position: 'absolute', left: '-111.5px', top: '48px', width: '227px', height: '227px' }}>
                      <div aria-hidden="true">
                        <div
                          style={{
                            position: 'absolute',
                            left: '62px',
                            top: '228.2px',
                            width: '99px',
                            height: '11.2px',
                            background:
                              'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.26) 0, rgba(63, 38, 16, 0.12) 50%, rgba(63, 38, 16, 0) 100%)',
                          }}
                        />
                        <div
                          style={{
                            position: 'absolute',
                            left: '55.7px',
                            top: '231.1px',
                            width: '33px',
                            height: '5.9px',
                            background:
                              'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                          }}
                        />
                        <div
                          style={{
                            position: 'absolute',
                            left: '138.4px',
                            top: '231.1px',
                            width: '33px',
                            height: '5.9px',
                            background:
                              'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                          }}
                        />
                      </div>

                      <div className="bump" style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                        <div
                          aria-hidden="true"
                          style={{ position: 'absolute', left: '26.4px', top: '179.9px', width: '171.6px', height: '59.4px' }}
                        >
                          <img alt="" src={src(skateboard)} style={{ width: '100%', height: '100%', display: 'block' }} />
                          <span
                            style={{
                              position: 'absolute',
                              left: '21.9%',
                              top: '66.7%',
                              width: '11.2px',
                              height: '11.2px',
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
                              width: '11.2px',
                              height: '11.2px',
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
                        left: '-80.93px',
                        top: '237.07px',
                        width: '16.00px',
                        height: '20.80px',
                        rotate: '-12deg',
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
                left: 'calc(50% + -103px)',
                top: '235px',
                width: '206px',
                height: '93px',
                display: 'block',
                color: '#fff8ee',
                textDecoration: 'none',
                fontSize: '14px',
                fontWeight: '700',
                lineHeight: '20px',
                whiteSpace: 'nowrap',
              }}
            >
              <svg
                aria-hidden="true"
                viewBox="127 235 206 93"
                style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
              >
                <KeyCreatePhone />
              </svg>

              <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                <svg
                  aria-hidden="true"
                  viewBox="127 235 206 93"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <path
                    className="capface"
                    d="M159.2 242.9A492 492 0 0 0 300.8 242.9Q310.1 241.4 311.7 250.8L317.6 286.3Q319.1 295.7 309.7 297.2A547 547 0 0 1 150.3 297.2Q140.9 295.7 142.4 286.3L148.3 250.8Q149.9 241.4 159.2 242.9Z"
                    fill="url(#kp1mF)"
                    stroke="url(#kp1E)"
                    strokeWidth="1.4"
                    strokeOpacity="0.6"
                  />
                  <path
                    d="M162.6 247.6A496.2 496.2 0 0 0 297.4 247.6Q305.8 246.4 307.1 254.8L311.4 282.5Q312.7 290.9 304.3 292.1A541.3 541.3 0 0 1 155.7 292.1Q147.3 290.9 148.6 282.5L152.9 254.8Q154.2 246.4 162.6 247.6Z"
                    fill="url(#kp1De)"
                  />
                </svg>
                <span className="label" style={{ position: 'absolute', inset: '0', display: 'block', transformOrigin: '50% 43%' }}>
                  <span style={{ position: 'absolute', left: '59.11px', top: '38.64px', translate: '-50% -50%', rotate: '4.85deg' }}>
                    Create
                  </span>{' '}
                  <span style={{ position: 'absolute', left: '100.35px', top: '40.49px', translate: '-50% -50%', rotate: '0.29deg' }}>
                    your
                  </span>{' '}
                  <span style={{ position: 'absolute', left: '132.78px', top: '39.65px', translate: '-50% -50%', rotate: '-3.29deg' }}>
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
                      left: '162.24px',
                      top: '37.11px',
                      translate: '-50% -50%',
                      rotate: '-6.55deg',
                      width: '16px',
                      height: '16px',
                      display: 'block',
                    }}
                  >
                    <path d="M4 12h15M13 5l7 7-7 7" />
                  </svg>
                </span>
              </span>
            </a>

            <nav aria-label="Explore One">
              <a
                className="key"
                href="/research"
                style={{
                  position: 'absolute',
                  left: 'calc(50% + -204px)',
                  top: '211px',
                  width: '126px',
                  height: '104px',
                  display: 'block',
                  color: '#1d1d1f',
                  textDecoration: 'none',
                  fontSize: '14px',
                  fontWeight: '600',
                  lineHeight: '20px',
                  whiteSpace: 'nowrap',
                }}
              >
                <svg
                  aria-hidden="true"
                  viewBox="26 211 126 104"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <KeyResearchPhone />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="26 211 126 104"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M65.1 219.5A492 492 0 0 0 131.7 238.1Q139.6 239.6 138.1 247.5L131 285.8Q129.5 293.7 121.6 292.2A547 547 0 0 1 45.8 271.1Q38.3 268.3 41.1 260.8L54.8 224.3Q57.6 216.8 65.1 219.5Z"
                      fill="url(#kp1sF)"
                      stroke="url(#kp1E)"
                      strokeWidth="1.4"
                      strokeOpacity="1"
                    />
                    <path
                      d="M67.5 224.9A496.2 496.2 0 0 0 127 241.4Q133.8 242.8 132.5 249.7L126.5 280.1Q125.1 287 118.3 285.6A541.3 541.3 0 0 1 52.1 267.2Q45.5 264.9 47.9 258.3L58.5 229.1Q60.9 222.5 67.5 224.9Z"
                      fill="url(#kp1Di)"
                    />
                  </svg>
                  <span className="label" style={{ position: 'absolute', inset: '0', display: 'block', transformOrigin: '50% 43%' }}>
                    <span style={{ position: 'absolute', left: '64.7px', top: '45.5px', translate: '-50% -50%', rotate: '15.6deg' }}>
                      Research
                    </span>
                  </span>
                </span>
              </a>

              <a
                className="key"
                href="/blog"
                style={{
                  position: 'absolute',
                  left: 'calc(50% + -85px)',
                  top: '314px',
                  width: '170px',
                  height: '71px',
                  display: 'block',
                  color: '#1d1d1f',
                  textDecoration: 'none',
                  fontSize: '14px',
                  fontWeight: '600',
                  lineHeight: '20px',
                  whiteSpace: 'nowrap',
                }}
              >
                <svg
                  aria-hidden="true"
                  viewBox="145 314 170 71"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <KeyBlogPhone />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="145 314 170 71"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M170.5 320.9A568 568 0 0 0 289.5 320.9Q297.5 320 298.4 327.9L301.3 351.8Q302.2 359.7 294.3 360.6A608 608 0 0 1 165.7 360.6Q157.8 359.7 158.7 351.8L161.6 327.9Q162.5 320 170.5 320.9Z"
                      fill="url(#kp2sF)"
                      stroke="url(#kp2E)"
                      strokeWidth="1.4"
                      strokeOpacity="1"
                    />
                    <path
                      d="M174.1 325.5A572.2 572.2 0 0 0 285.9 325.5Q292.8 324.8 293.6 331.7L295.4 347.7Q296.1 354.6 289.2 355.3A602.3 602.3 0 0 1 170.8 355.3Q163.9 354.6 164.6 347.7L166.4 331.7Q167.2 324.8 174.1 325.5Z"
                      fill="url(#kp2Di)"
                    />
                  </svg>
                  <span className="label" style={{ position: 'absolute', inset: '0', display: 'block', transformOrigin: '50% 43%' }}>
                    <span style={{ position: 'absolute', left: '85px', top: '30px', translate: '-50% -50%', rotate: '-0deg' }}>Blog</span>
                  </span>
                </span>
              </a>

              <a
                className="key"
                href="/developers"
                style={{
                  position: 'absolute',
                  left: 'calc(50% + 78px)',
                  top: '211px',
                  width: '126px',
                  height: '104px',
                  display: 'block',
                  color: '#1d1d1f',
                  textDecoration: 'none',
                  fontSize: '14px',
                  fontWeight: '600',
                  lineHeight: '20px',
                  whiteSpace: 'nowrap',
                }}
              >
                <svg
                  aria-hidden="true"
                  viewBox="308 211 126 104"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <KeyDevelopersPhone />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="308 211 126 104"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M328.3 238.1A492 492 0 0 0 394.9 219.5Q402.4 216.8 405.2 224.3L418.9 260.8Q421.7 268.3 414.2 271.1A547 547 0 0 1 338.4 292.2Q330.5 293.7 329 285.8L321.9 247.5Q320.4 239.6 328.3 238.1Z"
                      fill="url(#kp1sF)"
                      stroke="url(#kp1E)"
                      strokeWidth="1.4"
                      strokeOpacity="1"
                    />
                    <path
                      d="M333 241.4A496.2 496.2 0 0 0 392.5 224.9Q399.1 222.5 401.5 229.1L412.1 258.3Q414.5 264.9 407.9 267.2A541.3 541.3 0 0 1 341.7 285.6Q334.9 287 333.5 280.1L327.5 249.7Q326.2 242.8 333 241.4Z"
                      fill="url(#kp1Di)"
                    />
                  </svg>
                  <span className="label" style={{ position: 'absolute', inset: '0', display: 'block', transformOrigin: '50% 43%' }}>
                    <span
                      style={{
                        position: 'absolute',
                        left: '61.3px',
                        top: '45.5px',
                        translate: '-50% -50%',
                        rotate: '-15.6deg',
                        letterSpacing: '-.02em',
                      }}
                    >
                      Developers
                    </span>
                  </span>
                </span>
              </a>
            </nav>
          </section>
        </main>
      </div>
  );
}
