// Canvas board: "Stay in touch (carousel 3), desktop" (Carousel3GoldDesktop). Drawn at 1440 x 900.
import Logic from './logic.desktop';
import { to } from '../../../nav';
import { src } from '../../../lib/values';
import skateboard from '../../../assets/skateboard.webp';
import oneMascot from '../../../assets/one-mascot.png';
import Carousel3DesktopFlag1 from './Carousel3DesktopFlag1';
import Carousel3DesktopFlag2 from './Carousel3DesktopFlag2';
import Carousel3DesktopFlag3 from './Carousel3DesktopFlag3';
import Carousel3DesktopFlag4 from './Carousel3DesktopFlag4';
import Carousel3DesktopFlag5 from './Carousel3DesktopFlag5';
import KeyBackDesktop from '../../../art/KeyBackDesktop';
import KeyNextDesktop from '../../../art/KeyNextDesktop';
import KeySkipDesktop from '../../../art/KeySkipDesktop';
import KeyboardDesktop from '../../../art/KeyboardDesktop';
import '../../../styles/carousel-123-desktop.css';

export default class Carousel3Desktop extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui carousel-123-desktop">
        <main
          ref={v.screen}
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
                animation: 'breathe--carousel-123-desktop 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 90% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--carousel-123-desktop 10s ease-in-out 2.4s infinite alternate',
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
              <div className="words" style={{ position: 'absolute', left: '0', right: '0', top: '68px', zIndex: '1', textAlign: 'center' }}>
                <h1
                  style={{
                    position: 'relative',
                    zIndex: '1',
                    margin: '0',
                    padding: '10px 0 0',
                    lineHeight: '51.23px',
                    fontSize: '36px',
                    fontWeight: '700',
                    letterSpacing: '-0.55px',
                    color: '#1d1d1f',
                  }}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="-380 0 760 54"
                    style={{
                      position: 'absolute',
                      left: '50%',
                      top: '-32.92px',
                      width: '1052.31px',
                      height: '74.77px',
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
                      d="M-360 40L360 40M-360 60L360 60"
                      fill="none"
                      stroke="url(#headFadeD)"
                      strokeWidth=".6"
                    />
                    <path
                      className="pen p2"
                      pathLength="1"
                      d="M-155.6 35L-155.6 65M-104.2 35L-104.2 65M-98.5 35L-98.5 65M25.3 35L25.3 65M31.6 35L31.6 65M51.7 35L51.7 65"
                      fill="none"
                      stroke="#8c6a2b"
                      strokeWidth=".6"
                      strokeOpacity=".7"
                    />
                    <path
                      className="pen p3"
                      pathLength="1"
                      d="M-120.8 52.8A9.6 9.6 0 1 1 -101.6 52.8A9.6 9.6 0 1 1 -120.8 52.8M-120.8 43.2L-101.6 62.4M-120.8 62.4L-101.6 43.2M-86.7 52.8A9.6 9.6 0 1 1 -67.5 52.8A9.6 9.6 0 1 1 -86.7 52.8M-86.7 43.2L-67.5 62.4M-86.7 62.4L-67.5 43.2"
                      fill="none"
                      stroke="#e0d9c9"
                      strokeWidth=".65"
                      strokeOpacity=".9"
                    />
                    <g className="hatch" fill="#fff8ee" stroke="#8c6a2b" strokeWidth=".6">
                      <circle cx="-155.6" cy="60" r="1" />
                      <circle cx="-155.6" cy="40" r="1" />
                      <circle cx="51.7" cy="60" r="1" />
                      <circle cx="51.7" cy="40" r="1" />
                    </g>
                  </svg>
                  <span className="draft">One keeps</span> <span className="draft">you in</span>{' '}
                  <span
                    className="stamp"
                    style={{
                      position: 'relative',
                      display: 'inline-block',
                      margin: '0 1.38px 0 5.54px',
                      padding: '0 9.69px 4.15px',
                      backgroundColor: '#353432',
                      boxShadow: '0 0 0 2.08px #353432',
                      color: '#fff8ee',
                      borderRadius: '1.38px',
                      lineHeight: '41.54px',
                    }}
                  >
                    touch.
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
                  </span>
                </h1>

                <p
                  style={{
                    position: 'relative',
                    zIndex: '1',
                    width: '100%',
                    margin: '0 auto',
                    padding: '9px 0 0',
                    fontSize: '20px',
                    lineHeight: '28px',
                    letterSpacing: '-.01em',
                    color: '#5b554d',
                    textWrap: 'balance',
                  }}
                >
                  Send a message or share where you are, only with people you choose.
                </p>
              </div>

              <div
                className={v.way}
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '-914px',
                  zIndex: '2',
                  width: '0',
                  height: '0',
                  pointerEvents: 'none',
                  '--from': `${v.from ?? ''}`,
                }}
              >
                <div className="enter" style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0' }}>
                  <div
                    className="belt"
                    ref={v.belt}
                    style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', rotate: '9deg' }}
                  >
                    <div style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', rotate: '0deg' }}>
                      <div style={{ position: 'absolute', left: '0', top: '1071px', width: '0', height: '0' }}>
                        <div className="loose from-next" style={{ opacity: '0', visibility: 'hidden' }}>
                          <svg
                            className="line"
                            aria-hidden="true"
                            viewBox="-694 -300 694 397"
                            style={{
                              position: 'absolute',
                              left: '-892.3px',
                              top: '-70px',
                              width: '892.3px',
                              height: '510.4px',
                              display: 'block',
                              overflow: 'visible',
                              fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                            }}
                          >
                            <Carousel3DesktopFlag1 />
                          </svg>
                        </div>

                        <div className="loose from-back" style={{ opacity: '0', visibility: 'hidden' }}>
                          <svg
                            className="line"
                            aria-hidden="true"
                            viewBox="-708 -309 708 406"
                            style={{
                              position: 'absolute',
                              left: '-910.3px',
                              top: '-81.6px',
                              width: '910.3px',
                              height: '522px',
                              display: 'block',
                              overflow: 'visible',
                              fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                            }}
                          >
                            <Carousel3DesktopFlag2 />
                          </svg>
                        </div>

                        <div
                          style={{
                            position: 'absolute',
                            left: '0',
                            top: '0',
                            width: '0',
                            height: '0',
                            transformOrigin: '72.4px 526.3px',
                            rotate: '-1.28deg',
                          }}
                        >
                          <div style={{ position: 'absolute', left: '-219.7px', top: '64.6px', width: '447.2px', height: '447.2px' }}>
                            <div aria-hidden="true">
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '80.6px',
                                  top: '449.5px',
                                  width: '278.2px',
                                  height: '22.1px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.3) 0, rgba(63, 38, 16, 0.14) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '109.7px',
                                  top: '455.2px',
                                  width: '65px',
                                  height: '11.7px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '272.6px',
                                  top: '455.2px',
                                  width: '65px',
                                  height: '11.7px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                            </div>

                            <div className="bump" style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                              <div
                                aria-hidden="true"
                                style={{ position: 'absolute', left: '52px', top: '354.4px', width: '338px', height: '117px' }}
                              >
                                <img alt="" src={src(skateboard)} style={{ width: '100%', height: '100%', display: 'block' }} />
                                <span
                                  style={{
                                    position: 'absolute',
                                    left: '21.9%',
                                    top: '66.7%',
                                    width: '22.2px',
                                    height: '22.2px',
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
                                    width: '22.2px',
                                    height: '22.2px',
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
                                    style={{
                                      position: 'absolute',
                                      inset: '0',
                                      width: '100%',
                                      height: '100%',
                                      transformOrigin: '50% 90.5%',
                                    }}
                                  >
                                    <div style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                                      <img
                                        alt="One on a skateboard, pulling banners behind it"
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
                        </div>

                        <svg
                          className="line"
                          role="img"
                          aria-label={'Banners: Tell Mum I’m on my way., Location shared For 1 hour, Mum See you soon!'}
                          viewBox="-717 -315 717 412"
                          style={{
                            position: 'absolute',
                            left: '-921.9px',
                            top: '-89.3px',
                            width: '921.9px',
                            height: '529.7px',
                            display: 'block',
                            overflow: 'visible',
                            fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                          }}
                        >
                          <Carousel3DesktopFlag3 />
                        </svg>
                      </div>
                    </div>

                    <div
                      className="behind"
                      aria-hidden="true"
                      style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', rotate: '88deg' }}
                    >
                      <div style={{ position: 'absolute', left: '0', top: '1071px', width: '0', height: '0' }}>
                        <div
                          style={{
                            position: 'absolute',
                            left: '0',
                            top: '0',
                            width: '0',
                            height: '0',
                            transformOrigin: '72.4px 526.3px',
                            rotate: '-1.28deg',
                          }}
                        >
                          <div
                            aria-hidden="true"
                            style={{ position: 'absolute', left: '-219.7px', top: '64.6px', width: '447.2px', height: '447.2px' }}
                          >
                            <div aria-hidden="true">
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '80.6px',
                                  top: '449.5px',
                                  width: '278.2px',
                                  height: '22.1px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.3) 0, rgba(63, 38, 16, 0.14) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '109.7px',
                                  top: '455.2px',
                                  width: '65px',
                                  height: '11.7px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '272.6px',
                                  top: '455.2px',
                                  width: '65px',
                                  height: '11.7px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                            </div>

                            <div className="bump" style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                              <div
                                aria-hidden="true"
                                style={{ position: 'absolute', left: '52px', top: '354.4px', width: '338px', height: '117px' }}
                              >
                                <img alt="" src={src(skateboard)} style={{ width: '100%', height: '100%', display: 'block' }} />
                                <span
                                  style={{
                                    position: 'absolute',
                                    left: '21.9%',
                                    top: '66.7%',
                                    width: '22.2px',
                                    height: '22.2px',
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
                                    width: '22.2px',
                                    height: '22.2px',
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
                                    style={{
                                      position: 'absolute',
                                      inset: '0',
                                      width: '100%',
                                      height: '100%',
                                      transformOrigin: '50% 90.5%',
                                    }}
                                  >
                                    <div style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                                      <img alt="" src={src(oneMascot)} style={{ width: '100%', height: '100%', display: 'block' }} />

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
                        </div>

                        <svg
                          className="line"
                          aria-hidden="true"
                          viewBox="-717 -315 717 412"
                          style={{
                            position: 'absolute',
                            left: '-921.9px',
                            top: '-89.3px',
                            width: '921.9px',
                            height: '529.7px',
                            display: 'block',
                            overflow: 'visible',
                            fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                          }}
                        >
                          <Carousel3DesktopFlag4 />
                        </svg>
                      </div>
                    </div>

                    <div
                      className="ahead"
                      aria-hidden="true"
                      style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', rotate: '-88deg', opacity: '0' }}
                    >
                      <div style={{ position: 'absolute', left: '0', top: '1071px', width: '0', height: '0' }}>
                        <div
                          style={{
                            position: 'absolute',
                            left: '0',
                            top: '0',
                            width: '0',
                            height: '0',
                            transformOrigin: '72.4px 526.3px',
                            rotate: '-1.28deg',
                          }}
                        >
                          <div
                            aria-hidden="true"
                            style={{ position: 'absolute', left: '-219.7px', top: '64.6px', width: '447.2px', height: '447.2px' }}
                          >
                            <div aria-hidden="true">
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '80.6px',
                                  top: '449.5px',
                                  width: '278.2px',
                                  height: '22.1px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.3) 0, rgba(63, 38, 16, 0.14) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '109.7px',
                                  top: '455.2px',
                                  width: '65px',
                                  height: '11.7px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                              <div
                                style={{
                                  position: 'absolute',
                                  left: '272.6px',
                                  top: '455.2px',
                                  width: '65px',
                                  height: '11.7px',
                                  background:
                                    'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                                }}
                              />
                            </div>

                            <div className="bump" style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                              <div
                                aria-hidden="true"
                                style={{ position: 'absolute', left: '52px', top: '354.4px', width: '338px', height: '117px' }}
                              >
                                <img alt="" src={src(skateboard)} style={{ width: '100%', height: '100%', display: 'block' }} />
                                <span
                                  style={{
                                    position: 'absolute',
                                    left: '21.9%',
                                    top: '66.7%',
                                    width: '22.2px',
                                    height: '22.2px',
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
                                    width: '22.2px',
                                    height: '22.2px',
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
                                    style={{
                                      position: 'absolute',
                                      inset: '0',
                                      width: '100%',
                                      height: '100%',
                                      transformOrigin: '50% 90.5%',
                                    }}
                                  >
                                    <div style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                                      <img alt="" src={src(oneMascot)} style={{ width: '100%', height: '100%', display: 'block' }} />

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
                        </div>

                        <svg
                          className="line"
                          aria-hidden="true"
                          viewBox="-717 -315 717 412"
                          style={{
                            position: 'absolute',
                            left: '-921.9px',
                            top: '-89.3px',
                            width: '921.9px',
                            height: '529.7px',
                            display: 'block',
                            overflow: 'visible',
                            fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                          }}
                        >
                          <Carousel3DesktopFlag5 />
                        </svg>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <section style={{ position: 'relative', width: '100%', flex: '1 0 auto', textAlign: 'center' }}>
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
                <KeyboardDesktop />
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
                  clipPath: "path('M-40 98.2A1600 1600 0 0 0 2600 98.2L2600 1223L-40 1223Z')",
                  opacity: '.26',
                  mixBlendMode: 'multiply',
                  pointerEvents: 'none',
                }}
              />

              <a
                className="key main"
                href={to('Carousel4')}
                onClick={v.next}
                style={{
                  position: 'absolute',
                  zIndex: '2',
                  left: 'calc(50% + -141px)',
                  top: '198px',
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
                  viewBox="1139 198 282 105"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <KeyNextDesktop />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="1139 198 282 105"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M1169.5 204.3A1654 1654 0 0 0 1390.5 204.3Q1401.5 203.5 1402.3 214.5L1405.5 258.4Q1406.3 269.4 1395.3 270.1A1720 1720 0 0 1 1164.7 270.1Q1153.7 269.4 1154.5 258.4L1157.7 214.5Q1158.5 203.5 1169.5 204.3Z"
                      fill="url(#kd1mF)"
                      stroke="url(#kd1E)"
                      strokeWidth="1.4"
                      strokeOpacity="0.6"
                    />
                    <path
                      d="M1174.6 209.9A1659.2 1659.2 0 0 0 1385.4 209.9Q1395.4 209.2 1396.1 219.2L1398.4 252.8Q1399.1 262.8 1389.2 263.4A1712.9 1712.9 0 0 1 1170.8 263.4Q1160.9 262.8 1161.6 252.8L1163.9 219.2Q1164.6 209.2 1174.6 209.9Z"
                      fill="url(#kd1De)"
                    />
                  </svg>
                  <span style={{ position: 'absolute', left: '126.21px', top: '42.94px', translate: '-50% -50%', rotate: '0.5deg' }}>
                    Next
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
                      left: '166.33px',
                      top: '42.81px',
                      translate: '-50% -50%',
                      rotate: '-0.86deg',
                      width: '20.6px',
                      height: '20.6px',
                      display: 'block',
                    }}
                  >
                    <path d="M4 12h15M13 5l7 7-7 7" />
                  </svg>
                </span>
              </a>

              <nav aria-label="Move through the screens">
                <a
                  className="key"
                  href={to('Carousel2')}
                  onClick={v.back}
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + -289px)',
                    top: '181px',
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
                    viewBox="991 181 167 111"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <KeyBackDesktop />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="991 181 167 111"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1024.3 188.1A1654 1654 0 0 0 1134.9 201.6Q1143.9 202.4 1143.1 211.4L1139.2 259.2Q1138.4 268.2 1129.5 267.4A1720 1720 0 0 1 1013.8 253.3Q1004.9 251.9 1006.3 243L1014 195.6Q1015.4 186.7 1024.3 188.1Z"
                        fill="url(#kd1sF)"
                        stroke="url(#kd1E)"
                        strokeWidth="1.4"
                        strokeOpacity="1"
                      />
                      <path
                        d="M1028.9 194.1A1659.2 1659.2 0 0 0 1129 206.4Q1137 207.1 1136.3 215L1133.1 252.6Q1132.4 260.5 1124.4 259.8A1712.9 1712.9 0 0 1 1020.5 247.1Q1012.6 245.9 1013.8 238L1019.7 200.8Q1021 192.9 1028.9 194.1Z"
                        fill="url(#kd1Di)"
                      />
                    </svg>
                    <span style={{ position: 'absolute', left: '84.5px', top: '47.6px', translate: '-50% -50%', rotate: '7deg' }}>
                      Back
                    </span>
                  </span>
                </a>

                <a
                  className="key"
                  href={to('Flow1Login')}
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + 122px)',
                    top: '181px',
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
                    viewBox="1402 181 167 111"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <KeySkipDesktop />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="1402 181 167 111"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1425.1 201.6A1654 1654 0 0 0 1535.7 188.1Q1544.6 186.7 1546 195.6L1553.7 243Q1555.1 251.9 1546.2 253.3A1720 1720 0 0 1 1430.5 267.4Q1421.6 268.2 1420.8 259.2L1416.9 211.4Q1416.1 202.4 1425.1 201.6Z"
                        fill="url(#kd1sF)"
                        stroke="url(#kd1E)"
                        strokeWidth="1.4"
                        strokeOpacity="1"
                      />
                      <path
                        d="M1431 206.4A1659.2 1659.2 0 0 0 1531.1 194.1Q1539 192.9 1540.3 200.8L1546.2 238Q1547.4 245.9 1539.5 247.1A1712.9 1712.9 0 0 1 1435.6 259.8Q1427.6 260.5 1426.9 252.6L1423.7 215Q1423 207.1 1431 206.4Z"
                        fill="url(#kd1Di)"
                      />
                    </svg>
                    <span style={{ position: 'absolute', left: '82.5px', top: '47.6px', translate: '-50% -50%', rotate: '-7deg' }}>
                      Skip
                    </span>
                  </span>
                </a>

                <a
                  className="key step"
                  href={to('Carousel1')}
                  onClick={v.back}
                  aria-label="Screen 1 of 4"
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + -147px)',
                    top: '136px',
                    width: '77px',
                    height: '67px',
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
                    viewBox="1133 136 77 67"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <defs>
                      <radialGradient id="kdp1W" gradientUnits="userSpaceOnUse" cx="1280" cy="-1441" r="1648">
                        <stop offset="0.99150" stopColor="#b8894d" />
                        <stop offset="1.00000" stopColor="#9a6f33" />
                      </radialGradient>
                    </defs>
                    <path
                      d="M1147.6 161.1L1172.6 165L1198 164.5L1204.4 173.8L1203.4 202.3L1171.4 200.8L1139.4 198.9L1141.2 170.5Z"
                      fill="#3f2610"
                      fillOpacity="0.3"
                      stroke="#3f2610"
                      strokeOpacity="0.3"
                      strokeWidth="9.8"
                      strokeLinejoin="round"
                      style={{ filter: 'blur(3px)' }}
                    />
                    <path
                      d="M1147.6 161.1L1172.6 165L1198 164.5L1201.4 170L1200.4 195.3L1171.4 193.8L1142.4 191.9L1144.2 166.6Z"
                      fill="url(#kdp1W)"
                      stroke="url(#kdp1W)"
                      strokeWidth="7.2"
                      strokeLinejoin="round"
                    />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="1133 136 77 67"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1149.9 156.7A1608 1608 0 0 0 1196.3 159.8Q1202.8 160.1 1202.4 166.6L1201.6 183.6Q1201.3 190.1 1194.8 189.8A1638 1638 0 0 1 1147.4 186.6Q1140.9 186.1 1141.4 179.6L1142.9 162.7Q1143.4 156.2 1149.9 156.7Z"
                        fill="url(#kd0sF)"
                        stroke="url(#kd0E)"
                        strokeWidth="1"
                        strokeOpacity="1"
                      />
                      <path
                        d="M1152.8 160.3A1611.4 1611.4 0 0 0 1192.9 163Q1198.4 163.3 1198.1 168.8L1197.6 179.9Q1197.3 185.4 1191.8 185.1A1633.5 1633.5 0 0 1 1151 182.4Q1145.5 181.9 1145.9 176.4L1146.9 165.4Q1147.3 159.9 1152.8 160.3Z"
                        fill="url(#kd0Di)"
                      />
                    </svg>
                  </span>
                </a>

                <a
                  className="key step"
                  href={to('Carousel2')}
                  onClick={v.back}
                  aria-label="Screen 2 of 4"
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + -74px)',
                    top: '141px',
                    width: '75px',
                    height: '64px',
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
                    viewBox="1206 141 75 64"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <defs>
                      <radialGradient id="kdp2W" gradientUnits="userSpaceOnUse" cx="1280" cy="-1441" r="1648">
                        <stop offset="0.99150" stopColor="#b8894d" />
                        <stop offset="1.00000" stopColor="#9a6f33" />
                      </radialGradient>
                    </defs>
                    <path
                      d="M1219 165.4L1244.2 168.2L1269.5 166.5L1275.9 175.9L1275.8 204.4L1243.8 204L1211.7 203.3L1212.6 174.7Z"
                      fill="#3f2610"
                      fillOpacity="0.3"
                      stroke="#3f2610"
                      strokeOpacity="0.3"
                      strokeWidth="9.8"
                      strokeLinejoin="round"
                      style={{ filter: 'blur(3px)' }}
                    />
                    <path
                      d="M1219 165.4L1244.2 168.2L1269.5 166.5L1272.9 172L1272.8 197.4L1243.8 197L1214.7 196.3L1215.6 170.9Z"
                      fill="url(#kdp2W)"
                      stroke="url(#kdp2W)"
                      strokeWidth="7.2"
                      strokeLinejoin="round"
                    />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="1206 141 75 64"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1221.1 160.9A1608 1608 0 0 0 1267.6 162Q1274.1 162 1274 168.5L1274 185.5Q1273.9 192 1267.4 192A1638 1638 0 0 1 1219.9 190.9Q1213.4 190.6 1213.7 184.2L1214.4 167.2Q1214.6 160.7 1221.1 160.9Z"
                        fill="url(#kd0sF)"
                        stroke="url(#kd0E)"
                        strokeWidth="1"
                        strokeOpacity="1"
                      />
                      <path
                        d="M1224.2 164.4A1611.4 1611.4 0 0 0 1264.4 165.3Q1269.9 165.3 1269.8 170.8L1269.8 181.9Q1269.7 187.4 1264.2 187.4A1633.5 1633.5 0 0 1 1223.3 186.5Q1217.8 186.3 1218 180.8L1218.4 169.7Q1218.7 164.2 1224.2 164.4Z"
                        fill="url(#kd0Di)"
                      />
                    </svg>
                  </span>
                </a>

                <a
                  className="key step"
                  href={to('Carousel3')}
                  aria-label="Screen 3 of 4"
                  aria-current="step"
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + -1px)',
                    top: '141px',
                    width: '75px',
                    height: '64px',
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
                    viewBox="1279 141 75 64"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <defs>
                      <radialGradient id="kdp3W" gradientUnits="userSpaceOnUse" cx="1280" cy="-1441" r="1648">
                        <stop offset="0.99150" stopColor="#1d1d1f" />
                        <stop offset="1.00000" stopColor="#1d1d1f" />
                      </radialGradient>
                    </defs>
                    <path
                      d="M1290.5 166.5L1315.8 168.2L1341 165.4L1347.4 174.7L1348.3 203.3L1316.2 204L1284.2 204.4L1284.1 175.9Z"
                      fill="#3f2610"
                      fillOpacity="0.3"
                      stroke="#3f2610"
                      strokeOpacity="0.3"
                      strokeWidth="9.8"
                      strokeLinejoin="round"
                      style={{ filter: 'blur(3px)' }}
                    />
                    <path
                      d="M1290.5 166.5L1315.8 168.2L1341 165.4L1344.4 170.9L1345.3 196.3L1316.2 197L1287.2 197.4L1287.1 172Z"
                      fill="url(#kdp3W)"
                      stroke="url(#kdp3W)"
                      strokeWidth="7.2"
                      strokeLinejoin="round"
                    />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="1279 141 75 64"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1292.4 162A1608 1608 0 0 0 1338.9 160.9Q1345.4 160.7 1345.6 167.2L1346.3 184.2Q1346.6 190.6 1340.1 190.9A1638 1638 0 0 1 1292.6 192Q1286.1 192 1286 185.5L1286 168.5Q1285.9 162 1292.4 162Z"
                        fill="url(#kd0mF)"
                        stroke="url(#kd0E)"
                        strokeWidth="1"
                        strokeOpacity="0.6"
                      />
                      <path
                        d="M1295.6 165.3A1611.4 1611.4 0 0 0 1335.8 164.4Q1341.3 164.2 1341.6 169.7L1342 180.8Q1342.2 186.3 1336.7 186.5A1633.5 1633.5 0 0 1 1295.8 187.4Q1290.3 187.4 1290.2 181.9L1290.2 170.8Q1290.1 165.3 1295.6 165.3Z"
                        fill="url(#kd0De)"
                      />
                    </svg>
                  </span>
                </a>

                <a
                  className="key step"
                  href={to('Carousel4')}
                  onClick={v.next}
                  aria-label="Screen 4 of 4"
                  style={{
                    position: 'absolute',
                    left: 'calc(50% + 70px)',
                    top: '136px',
                    width: '77px',
                    height: '67px',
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
                    viewBox="1350 136 77 67"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <defs>
                      <radialGradient id="kdp4W" gradientUnits="userSpaceOnUse" cx="1280" cy="-1441" r="1648">
                        <stop offset="0.99150" stopColor="#b8894d" />
                        <stop offset="1.00000" stopColor="#9a6f33" />
                      </radialGradient>
                    </defs>
                    <path
                      d="M1362 164.5L1387.4 165L1412.4 161.1L1418.8 170.5L1420.6 198.9L1388.6 200.8L1356.6 202.3L1355.6 173.8Z"
                      fill="#3f2610"
                      fillOpacity="0.3"
                      stroke="#3f2610"
                      strokeOpacity="0.3"
                      strokeWidth="9.8"
                      strokeLinejoin="round"
                      style={{ filter: 'blur(3px)' }}
                    />
                    <path
                      d="M1362 164.5L1387.4 165L1412.4 161.1L1415.8 166.6L1417.6 191.9L1388.6 193.8L1359.6 195.3L1358.6 170Z"
                      fill="url(#kdp4W)"
                      stroke="url(#kdp4W)"
                      strokeWidth="7.2"
                      strokeLinejoin="round"
                    />
                  </svg>

                  <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                    <svg
                      aria-hidden="true"
                      viewBox="1350 136 77 67"
                      style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                    >
                      <path
                        className="capface"
                        d="M1363.7 159.8A1608 1608 0 0 0 1410.1 156.7Q1416.6 156.2 1417.1 162.7L1418.6 179.6Q1419.1 186.1 1412.6 186.6A1638 1638 0 0 1 1365.2 189.8Q1358.7 190.1 1358.4 183.6L1357.6 166.6Q1357.2 160.1 1363.7 159.8Z"
                        fill="url(#kd0sF)"
                        stroke="url(#kd0E)"
                        strokeWidth="1"
                        strokeOpacity="1"
                      />
                      <path
                        d="M1367.1 163A1611.4 1611.4 0 0 0 1407.2 160.3Q1412.7 159.9 1413.1 165.4L1414.1 176.4Q1414.5 181.9 1409 182.4A1633.5 1633.5 0 0 1 1368.2 185.1Q1362.7 185.4 1362.4 179.9L1361.9 168.8Q1361.6 163.3 1367.1 163Z"
                        fill="url(#kd0Di)"
                      />
                    </svg>
                  </span>
                </a>
              </nav>
            </section>
          </div>
        </main>
      </div>
    );
  }
}
