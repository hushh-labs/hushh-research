// Canvas board: "Stay in touch (carousel 3), phone" (Carousel3GoldPhone). Drawn at 390 x 844.
import Logic from './logic.phone';
import { to } from '../../../nav';
import { src } from '../../../lib/values';
import skateboard from '../../../assets/skateboard.webp';
import oneMascot from '../../../assets/one-mascot.png';
import Carousel3PhoneFlag1 from './Carousel3PhoneFlag1';
import Carousel3PhoneFlag2 from './Carousel3PhoneFlag2';
import Carousel3PhoneFlag3 from './Carousel3PhoneFlag3';
import Carousel3PhoneFlag4 from './Carousel3PhoneFlag4';
import Carousel3PhoneFlag5 from './Carousel3PhoneFlag5';
import Carousel3PhoneFlag6 from './Carousel3PhoneFlag6';
import Carousel3PhoneFlag7 from './Carousel3PhoneFlag7';
import Carousel3PhoneFlag8 from './Carousel3PhoneFlag8';
import Carousel3PhoneFlag9 from './Carousel3PhoneFlag9';
import KeyBackPhone from '../../../art/KeyBackPhone';
import KeyNextPhone from '../../../art/KeyNextPhone';
import KeySkipPhone from '../../../art/KeySkipPhone';
import KeyboardPhone from '../../../art/KeyboardPhone';
import './phone.css';

export default class Carousel3Phone extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui carousel3-phone">
        <main
          className="screen"
          ref={v.screen}
          style={{
            width: '390px',
            height: '844px',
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
                animation: 'breathe--carousel3-phone 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(112% 68% at 100% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--carousel3-phone 10s ease-in-out 2.4s infinite alternate',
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

          <div className="words" style={{ position: 'absolute', left: '0', right: '0', top: '172px', zIndex: '1', textAlign: 'center' }}>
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
                viewBox="-195 0 390 92"
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: '-25.35px',
                  width: '360px',
                  height: '84.92px',
                  translate: '-50% 0',
                  zIndex: '-1',
                  display: 'block',
                  overflow: 'visible',
                }}
              >
                <defs>
                  <linearGradient id="headFadeP" x1="-165" y1="0" x2="165" y2="0" gradientUnits="userSpaceOnUse">
                    <stop offset="0" stopColor="#8c6a2b" stopOpacity="0" />
                    <stop offset=".2" stopColor="#8c6a2b" stopOpacity=".6" />
                    <stop offset=".8" stopColor="#8c6a2b" stopOpacity=".6" />
                    <stop offset="1" stopColor="#8c6a2b" stopOpacity="0" />
                  </linearGradient>
                </defs>
                <path
                  className="pen p1"
                  pathLength="1"
                  d="M-165 38L165 38M-165 58L165 58M-165 75L165 75M-165 95L165 95"
                  fill="none"
                  stroke="url(#headFadeP)"
                  strokeWidth=".6"
                />
                <path
                  className="pen p2"
                  pathLength="1"
                  d="M-65.3 33L-65.3 63M-13.9 33L-13.9 63M-8.1 33L-8.1 63M66.3 33L66.3 63M-88.2 70L-88.2 100M-43.1 70L-43.1 100M-36.9 70L-36.9 100M-16.7 70L-16.7 100"
                  fill="none"
                  stroke="#8c6a2b"
                  strokeWidth=".6"
                  strokeOpacity=".7"
                />
                <path
                  className="pen p3"
                  pathLength="1"
                  d="M-30.5 50.8A9.6 9.6 0 1 1 -11.3 50.8A9.6 9.6 0 1 1 -30.5 50.8M-30.5 41.2L-11.3 60.4M-30.5 60.4L-11.3 41.2M3.6 50.8A9.6 9.6 0 1 1 22.8 50.8A9.6 9.6 0 1 1 3.6 50.8M3.6 41.2L22.8 60.4M3.6 60.4L22.8 41.2M-74.8 87.8A9.6 9.6 0 1 1 -55.6 87.8A9.6 9.6 0 1 1 -74.8 87.8M-74.8 78.2L-55.6 97.4M-74.8 97.4L-55.6 78.2"
                  fill="none"
                  stroke="#e0d9c9"
                  strokeWidth=".65"
                  strokeOpacity=".9"
                />
                <g className="hatch" fill="#fff8ee" stroke="#8c6a2b" strokeWidth=".6">
                  <circle cx="-65.3" cy="58" r="1" />
                  <circle cx="-65.3" cy="38" r="1" />
                  <circle cx="66.3" cy="58" r="1" />
                  <circle cx="66.3" cy="38" r="1" />
                  <circle cx="-88.2" cy="95" r="1" />
                  <circle cx="-88.2" cy="75" r="1" />
                  <circle cx="-16.7" cy="95" r="1" />
                  <circle cx="-16.7" cy="75" r="1" />
                </g>
              </svg>
              <span className="draft">One keeps</span>
              <br />
              <span className="draft">you in</span>{' '}
              <span
                className="stamp"
                style={{
                  position: 'relative',
                  display: 'inline-block',
                  margin: '0 0.92px 0 3.69px',
                  padding: '0 6.46px 2.77px',
                  backgroundColor: '#353432',
                  boxShadow: '0 0 0 1.5px #353432',
                  color: '#fff8ee',
                  borderRadius: '1px',
                  lineHeight: '27.69px',
                }}
              >
                touch.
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
              </span>
            </h1>

            <p
              style={{
                position: 'relative',
                zIndex: '1',
                width: '318px',
                margin: '0 auto',
                padding: '13px 0 0',
                fontSize: '16px',
                lineHeight: '22px',
                letterSpacing: '-.01em',
                color: '#5b554d',
                textWrap: 'balance',
              }}
            >
              Send a message or share where you are,
              <br />
              only with people you choose.
            </p>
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
              <KeyboardPhone />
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
                clipPath: "path('M-60 252.1A450 450 0 0 0 520 252.1L520 536L-60 536Z')",
                opacity: '.26',
                mixBlendMode: 'multiply',
                pointerEvents: 'none',
              }}
            />

            <div
              className={`${v.way ?? ''} ride`}
              role="group"
              aria-label={'Banners: Tell Mum I’m on my way., Location shared For 1 hour, Mum See you soon!'}
              style={{
                position: 'absolute',
                left: '50%',
                top: '-232px',
                zIndex: '1',
                width: '0',
                height: '0',
                pointerEvents: 'none',
                '--from': `${v.from ?? ''}`,
              }}
            >
              <div
                className="flag2"
                style={{
                  position: 'absolute',
                  left: '0',
                  top: '0',
                  width: '0',
                  height: '0',
                  rotate: '28.50deg',
                  translate: '-288.3px -156.5px',
                }}
              >
                <div
                  className="loose from-next"
                  style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', opacity: '0', visibility: 'hidden' }}
                >
                  <svg
                    className="line"
                    aria-hidden="true"
                    viewBox="-110.5 -50 221 100"
                    style={{
                      position: 'absolute',
                      left: '-110.5px',
                      top: '278px',
                      width: '221px',
                      height: '100px',
                      display: 'block',
                      overflow: 'visible',
                      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                    }}
                  >
                    <Carousel3PhoneFlag1 />
                  </svg>
                </div>

                <div
                  className="loose from-back"
                  style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', opacity: '0', visibility: 'hidden' }}
                >
                  <svg
                    className="line"
                    aria-hidden="true"
                    viewBox="-120 -50 240 100"
                    style={{
                      position: 'absolute',
                      left: '-120px',
                      top: '278px',
                      width: '240px',
                      height: '100px',
                      display: 'block',
                      overflow: 'visible',
                      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                    }}
                  >
                    <Carousel3PhoneFlag2 />
                  </svg>
                </div>

                <svg
                  className="line"
                  aria-hidden="true"
                  viewBox="-111.5 -50 223 100"
                  style={{
                    position: 'absolute',
                    left: '-111.5px',
                    top: '278px',
                    width: '223px',
                    height: '100px',
                    display: 'block',
                    overflow: 'visible',
                    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                  }}
                >
                  <Carousel3PhoneFlag3 />
                </svg>
              </div>

              <div
                className="flag1"
                style={{
                  position: 'absolute',
                  left: '0',
                  top: '0',
                  width: '0',
                  height: '0',
                  rotate: '28.50deg',
                  translate: '-134.5px -73px',
                }}
              >
                <div
                  className="loose from-next"
                  style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', opacity: '0', visibility: 'hidden' }}
                >
                  <svg
                    className="line"
                    aria-hidden="true"
                    viewBox="-115.5 -50 231 100"
                    style={{
                      position: 'absolute',
                      left: '-115.5px',
                      top: '278px',
                      width: '231px',
                      height: '100px',
                      display: 'block',
                      overflow: 'visible',
                      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                    }}
                  >
                    <Carousel3PhoneFlag4 />
                  </svg>
                </div>

                <div
                  className="loose from-back"
                  style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', opacity: '0', visibility: 'hidden' }}
                >
                  <svg
                    className="line"
                    aria-hidden="true"
                    viewBox="-110 -50 220 100"
                    style={{
                      position: 'absolute',
                      left: '-110px',
                      top: '278px',
                      width: '220px',
                      height: '100px',
                      display: 'block',
                      overflow: 'visible',
                      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                    }}
                  >
                    <Carousel3PhoneFlag5 />
                  </svg>
                </div>

                <svg
                  className="line"
                  aria-hidden="true"
                  viewBox="-125.5 -50 251 100"
                  style={{
                    position: 'absolute',
                    left: '-125.5px',
                    top: '278px',
                    width: '251px',
                    height: '100px',
                    display: 'block',
                    overflow: 'visible',
                    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                  }}
                >
                  <Carousel3PhoneFlag6 />
                </svg>
              </div>

              <div
                className="flag0"
                style={{
                  position: 'absolute',
                  left: '0',
                  top: '0',
                  width: '0',
                  height: '0',
                  rotate: '23.83deg',
                  translate: '-0.3px -0.1px',
                }}
              >
                <div
                  className="loose from-next"
                  style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', opacity: '0', visibility: 'hidden' }}
                >
                  <svg
                    className="line"
                    aria-hidden="true"
                    viewBox="-115.5 -50 231 100"
                    style={{
                      position: 'absolute',
                      left: '-115.5px',
                      top: '278px',
                      width: '231px',
                      height: '100px',
                      display: 'block',
                      overflow: 'visible',
                      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                    }}
                  >
                    <Carousel3PhoneFlag7 />
                  </svg>
                </div>

                <div
                  className="loose from-back"
                  style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', opacity: '0', visibility: 'hidden' }}
                >
                  <svg
                    className="line"
                    aria-hidden="true"
                    viewBox="-118.5 -50 237 100"
                    style={{
                      position: 'absolute',
                      left: '-118.5px',
                      top: '278px',
                      width: '237px',
                      height: '100px',
                      display: 'block',
                      overflow: 'visible',
                      fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                    }}
                  >
                    <Carousel3PhoneFlag8 />
                  </svg>
                </div>

                <svg
                  className="line"
                  aria-hidden="true"
                  viewBox="-116 -50 232 100"
                  style={{
                    position: 'absolute',
                    left: '-116px',
                    top: '278px',
                    width: '232px',
                    height: '100px',
                    display: 'block',
                    overflow: 'visible',
                    fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif",
                  }}
                >
                  <Carousel3PhoneFlag9 />
                </svg>

                <div style={{ position: 'absolute', left: '89px', top: '328px', width: '0', height: '0' }}>
                  <div className="rope" style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0' }}>
                    <svg
                      className="line"
                      aria-hidden="true"
                      viewBox="-10 -40 160 160"
                      style={{
                        position: 'absolute',
                        left: '-10px',
                        top: '-40px',
                        width: '160px',
                        height: '160px',
                        display: 'block',
                        overflow: 'visible',
                      }}
                    >
                      <path d="M0 4.2C17.6 9.2 77 33.9 94.7 47.2" fill="none" stroke="#1d1d1f" strokeWidth="3.2" strokeLinecap="round">
                        <animate
                          attributeName="d"
                          values="M0 4.2C17.6 9.2 77 33.9 94.7 47.2;M0 3.7C17.6 8.7 77 34.2 94.7 47.2;M0 2.3C17.6 7.3 77 35.4 94.7 47.2;M0 0.2C17.6 5.2 77 37.1 94.7 47.2;M0 -1.9C17.6 3.1 77 38.8 94.7 47.2;M0 -3.5C17.6 1.5 77 40.1 94.7 47.2;M0 -4.2C17.6 0.8 77 40.6 94.7 47.2;M0 -3.7C17.6 1.3 77 40.2 94.7 47.2;M0 -2.3C17.6 2.7 77 39.1 94.7 47.2;M0 -0.2C17.6 4.8 77 37.4 94.7 47.2;M0 1.9C17.6 6.9 77 35.7 94.7 47.2;M0 3.5C17.6 8.5 77 34.4 94.7 47.2;M0 4.2C17.6 9.2 77 33.9 94.7 47.2"
                          dur="2.3s"
                          repeatCount="indefinite"
                        />
                      </path>
                      <path
                        d="M0 4.2C17.6 9.2 77 33.9 94.7 47.2"
                        fill="none"
                        stroke="#e3be79"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeDasharray="3 3.4"
                      >
                        <animate
                          attributeName="d"
                          values="M0 4.2C17.6 9.2 77 33.9 94.7 47.2;M0 3.7C17.6 8.7 77 34.2 94.7 47.2;M0 2.3C17.6 7.3 77 35.4 94.7 47.2;M0 0.2C17.6 5.2 77 37.1 94.7 47.2;M0 -1.9C17.6 3.1 77 38.8 94.7 47.2;M0 -3.5C17.6 1.5 77 40.1 94.7 47.2;M0 -4.2C17.6 0.8 77 40.6 94.7 47.2;M0 -3.7C17.6 1.3 77 40.2 94.7 47.2;M0 -2.3C17.6 2.7 77 39.1 94.7 47.2;M0 -0.2C17.6 4.8 77 37.4 94.7 47.2;M0 1.9C17.6 6.9 77 35.7 94.7 47.2;M0 3.5C17.6 8.5 77 34.4 94.7 47.2;M0 4.2C17.6 9.2 77 33.9 94.7 47.2"
                          dur="2.3s"
                          repeatCount="indefinite"
                        />
                      </path>
                      <g transform="translate(0 0)">
                        <g transform="translate(0 4.19)">
                          <animateTransform
                            attributeName="transform"
                            type="translate"
                            values="0 4.19;0 3.75;0 2.30;0 0.23;0 -1.89;0 -3.51;0 -4.19;0 -3.75;0 -2.30;0 -0.23;0 1.89;0 3.51;0 4.19"
                            dur="2.3s"
                            repeatCount="indefinite"
                          />
                          <g transform="rotate(0.0)">
                            <circle r="3.4" fill="none" stroke="#1d1d1f" strokeWidth="2.1" />
                          </g>
                        </g>
                      </g>
                    </svg>
                  </div>
                </div>
              </div>

              <div
                className="one"
                ref={v.belt}
                style={{ position: 'absolute', left: '0', top: '0', width: '0', height: '0', rotate: '-15.00deg', translate: '0px -0px' }}
              >
                <div style={{ position: 'absolute', left: '0', top: '86.9px', width: '0', height: '0' }}>
                  <div
                    style={{
                      position: 'absolute',
                      left: '0',
                      top: '0',
                      width: '0',
                      height: '0',
                      transformOrigin: '46.8px 359.5px',
                      rotate: '-1.28deg',
                    }}
                  >
                    <div style={{ position: 'absolute', left: '-142px', top: '61.2px', width: '289px', height: '289px' }}>
                      <div aria-hidden="true">
                        <div
                          style={{
                            position: 'absolute',
                            left: '79px',
                            top: '290.5px',
                            width: '126px',
                            height: '14.3px',
                            background:
                              'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.26) 0, rgba(63, 38, 16, 0.12) 50%, rgba(63, 38, 16, 0) 100%)',
                          }}
                        />
                        <div
                          style={{
                            position: 'absolute',
                            left: '70.9px',
                            top: '294.2px',
                            width: '42px',
                            height: '7.6px',
                            background:
                              'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                          }}
                        />
                        <div
                          style={{
                            position: 'absolute',
                            left: '176.1px',
                            top: '294.2px',
                            width: '42px',
                            height: '7.6px',
                            background:
                              'radial-gradient(50% 50% at 50% 50%, rgba(63, 38, 16, 0.42) 0, rgba(63, 38, 16, 0.19) 50%, rgba(63, 38, 16, 0) 100%)',
                          }}
                        />
                      </div>

                      <div className="bump" style={{ position: 'absolute', inset: '0', width: '100%', height: '100%' }}>
                        <div
                          aria-hidden="true"
                          style={{ position: 'absolute', left: '33.6px', top: '229px', width: '218.4px', height: '75.6px' }}
                        >
                          <img alt="" src={src(skateboard)} style={{ width: '100%', height: '100%', display: 'block' }} />
                          <span
                            style={{
                              position: 'absolute',
                              left: '21.9%',
                              top: '66.7%',
                              width: '14.3px',
                              height: '14.3px',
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
                              width: '14.3px',
                              height: '14.3px',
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
                </div>

                <svg
                  aria-hidden="true"
                  viewBox="-14 -14 28 32"
                  style={{
                    position: 'absolute',
                    left: '-106.5px',
                    top: '393.4px',
                    width: '28px',
                    height: '32px',
                    display: 'block',
                    overflow: 'visible',
                  }}
                >
                  <g transform="scale(0.84)" fill="none" strokeLinecap="round">
                    <path d="M1-6C6-4 7 5 2 9M4.5-6.5C9.5-4 10 5.5 5.5 9.5" stroke="#1d1d1f" strokeWidth="3.6" />
                    <path d="M1-6C6-4 7 5 2 9M4.5-6.5C9.5-4 10 5.5 5.5 9.5" stroke="#e3be79" strokeWidth="1.6" strokeDasharray="2.4 2.6" />
                    <path d="M0 0C-5 5-6 9-4 14M0 0C1 6 0 10 3 13" stroke="#1d1d1f" strokeWidth="2.6" />
                    <circle r="4.2" fill="#353432" stroke="#1d1d1f" strokeWidth="1.4" />
                  </g>
                </svg>
              </div>
            </div>

            <a
              className="key main"
              href={to('Carousel4')}
              onClick={v.next}
              style={{
                position: 'absolute',
                zIndex: '2',
                left: 'calc(50% + -103px)',
                top: '247px',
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
                viewBox="127 247 206 93"
                style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
              >
                <KeyNextPhone />
              </svg>

              <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                <svg
                  aria-hidden="true"
                  viewBox="127 247 206 93"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <path
                    className="capface"
                    d="M159.2 254.9A492 492 0 0 0 300.8 254.9Q310.1 253.4 311.7 262.8L317.6 298.3Q319.1 307.7 309.7 309.2A547 547 0 0 1 150.3 309.2Q140.9 307.7 142.4 298.3L148.3 262.8Q149.9 253.4 159.2 254.9Z"
                    fill="url(#kp1mF)"
                    stroke="url(#kp1E)"
                    strokeWidth="1.4"
                    strokeOpacity="0.6"
                  />
                  <path
                    d="M162.6 259.6A496.2 496.2 0 0 0 297.4 259.6Q305.8 258.4 307.1 266.8L311.4 294.5Q312.7 302.9 304.3 304.1A541.3 541.3 0 0 1 155.7 304.1Q147.3 302.9 148.6 294.5L152.9 266.8Q154.2 258.4 162.6 259.6Z"
                    fill="url(#kp1De)"
                  />
                </svg>
                <span className="label" style={{ position: 'absolute', inset: '0', display: 'block', transformOrigin: '50% 43%' }}>
                  <span style={{ position: 'absolute', left: '91.5px', top: '40.37px', translate: '-50% -50%', rotate: '1.27deg' }}>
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
                      left: '122.7px',
                      top: '40.13px',
                      translate: '-50% -50%',
                      rotate: '-2.17deg',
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

            <nav aria-label="Move through the screens">
              <a
                className="key"
                href={to('Carousel2')}
                onClick={v.back}
                style={{
                  position: 'absolute',
                  left: 'calc(50% + -204px)',
                  top: '223px',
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
                  viewBox="26 223 126 104"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <KeyBackPhone />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="26 223 126 104"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M65.1 231.5A492 492 0 0 0 131.7 250.1Q139.6 251.6 138.1 259.5L131 297.8Q129.5 305.7 121.6 304.2A547 547 0 0 1 45.8 283.1Q38.3 280.3 41.1 272.8L54.8 236.3Q57.6 228.8 65.1 231.5Z"
                      fill="url(#kp1sF)"
                      stroke="url(#kp1E)"
                      strokeWidth="1.4"
                      strokeOpacity="1"
                    />
                    <path
                      d="M67.5 236.9A496.2 496.2 0 0 0 127 253.4Q133.8 254.8 132.5 261.7L126.5 292.1Q125.1 299 118.3 297.6A541.3 541.3 0 0 1 52.1 279.2Q45.5 276.9 47.9 270.3L58.5 241.1Q60.9 234.5 67.5 236.9Z"
                      fill="url(#kp1Di)"
                    />
                  </svg>
                  <span className="label" style={{ position: 'absolute', inset: '0', display: 'block', transformOrigin: '50% 43%' }}>
                    <span style={{ position: 'absolute', left: '64.7px', top: '45.5px', translate: '-50% -50%', rotate: '15.6deg' }}>
                      Back
                    </span>
                  </span>
                </span>
              </a>

              <a
                className="key"
                href={to('Flow1Login')}
                style={{
                  position: 'absolute',
                  left: 'calc(50% + 78px)',
                  top: '223px',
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
                  viewBox="308 223 126 104"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <KeySkipPhone />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="308 223 126 104"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M328.3 250.1A492 492 0 0 0 394.9 231.5Q402.4 228.8 405.2 236.3L418.9 272.8Q421.7 280.3 414.2 283.1A547 547 0 0 1 338.4 304.2Q330.5 305.7 329 297.8L321.9 259.5Q320.4 251.6 328.3 250.1Z"
                      fill="url(#kp1sF)"
                      stroke="url(#kp1E)"
                      strokeWidth="1.4"
                      strokeOpacity="1"
                    />
                    <path
                      d="M333 253.4A496.2 496.2 0 0 0 392.5 236.9Q399.1 234.5 401.5 241.1L412.1 270.3Q414.5 276.9 407.9 279.2A541.3 541.3 0 0 1 341.7 297.6Q334.9 299 333.5 292.1L327.5 261.7Q326.2 254.8 333 253.4Z"
                      fill="url(#kp1Di)"
                    />
                  </svg>
                  <span className="label" style={{ position: 'absolute', inset: '0', display: 'block', transformOrigin: '50% 43%' }}>
                    <span style={{ position: 'absolute', left: '61.3px', top: '45.5px', translate: '-50% -50%', rotate: '-15.6deg' }}>
                      Skip
                    </span>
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
                  left: 'calc(50% + -95px)',
                  top: '197px',
                  width: '52px',
                  height: '57px',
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
                  viewBox="135 197 52 57"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <defs>
                    <radialGradient id="kpp1W" gradientUnits="userSpaceOnUse" cx="230" cy="-228" r="486">
                      <stop offset="0.97531" stopColor="#b8894d" />
                      <stop offset="1.00000" stopColor="#9a6f33" />
                    </radialGradient>
                  </defs>
                  <path
                    d="M148.6 221.6L161.9 225.8L176 225.7L181.6 233.9L180.2 253.9L160.3 252L140.4 249.7L143 229.8Z"
                    fill="#3f2610"
                    fillOpacity="0.3"
                    stroke="#3f2610"
                    strokeOpacity="0.3"
                    strokeWidth="8.2"
                    strokeLinejoin="round"
                    style={{ filter: 'blur(3px)' }}
                  />
                  <path
                    d="M148.6 221.6L161.9 225.8L176 225.7L178.6 230.1L177.2 246.9L160.3 245L143.4 242.7L146 226Z"
                    fill="url(#kpp1W)"
                    stroke="url(#kpp1W)"
                    strokeWidth="6.1"
                    strokeLinejoin="round"
                  />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="135 197 52 57"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M150.9 218.1A457 457 0 0 0 174.8 221.7Q180.2 222.3 179.6 227.8L178.6 237.7Q178 243.2 172.5 242.5A478 478 0 0 1 147 238.7Q141.6 237.7 142.6 232.3L144.4 222.5Q145.4 217.1 150.9 218.1Z"
                      fill="url(#kp0sF)"
                      stroke="url(#kp0E)"
                      strokeWidth="1"
                      strokeOpacity="1"
                    />
                    <path
                      d="M152.7 221.2A459.7 459.7 0 0 0 172.2 224.1Q176.6 224.6 176.1 229.1L175.5 234.7Q174.9 239.1 170.5 238.6A474.3 474.3 0 0 1 150.1 235.5Q145.6 234.8 146.4 230.3L147.4 224.8Q148.2 220.4 152.7 221.2Z"
                      fill="url(#kp0Di)"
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
                  left: 'calc(50% + -48px)',
                  top: '203px',
                  width: '50px',
                  height: '54px',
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
                  viewBox="182 203 50 54"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <defs>
                    <radialGradient id="kpp2W" gradientUnits="userSpaceOnUse" cx="230" cy="-228" r="486">
                      <stop offset="0.97531" stopColor="#b8894d" />
                      <stop offset="1.00000" stopColor="#9a6f33" />
                    </radialGradient>
                  </defs>
                  <path
                    d="M193.5 227.4L207.2 230.3L221.2 228.8L226.8 237L226.7 257.1L206.7 256.6L186.7 255.6L187.9 235.7Z"
                    fill="#3f2610"
                    fillOpacity="0.3"
                    stroke="#3f2610"
                    strokeOpacity="0.3"
                    strokeWidth="8.2"
                    strokeLinejoin="round"
                    style={{ filter: 'blur(3px)' }}
                  />
                  <path
                    d="M193.5 227.4L207.2 230.3L221.2 228.8L223.8 233.2L223.7 250.1L206.7 249.6L189.7 248.6L190.9 231.8Z"
                    fill="url(#kpp2W)"
                    stroke="url(#kpp2W)"
                    strokeWidth="6.1"
                    strokeLinejoin="round"
                  />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="182 203 50 54"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M195.5 223.7A457 457 0 0 0 219.6 224.9Q225.1 225 225.1 230.5L224.9 240.5Q224.9 246 219.4 245.9A478 478 0 0 1 193.6 244.6Q188.1 244.2 188.6 238.7L189.5 228.7Q190 223.2 195.5 223.7Z"
                      fill="url(#kp0sF)"
                      stroke="url(#kp0E)"
                      strokeWidth="1"
                      strokeOpacity="1"
                    />
                    <path
                      d="M197.6 226.6A459.7 459.7 0 0 0 217.2 227.5Q221.7 227.6 221.7 232.1L221.6 237.8Q221.5 242.3 217 242.1A474.3 474.3 0 0 1 196.4 241.1Q191.9 240.8 192.3 236.3L192.7 230.7Q193.1 226.2 197.6 226.6Z"
                      fill="url(#kp0Di)"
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
                  left: 'calc(50% + -2px)',
                  top: '203px',
                  width: '50px',
                  height: '54px',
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
                  viewBox="228 203 50 54"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <defs>
                    <radialGradient id="kpp3W" gradientUnits="userSpaceOnUse" cx="230" cy="-228" r="486">
                      <stop offset="0.97531" stopColor="#1d1d1f" />
                      <stop offset="1.00000" stopColor="#1d1d1f" />
                    </radialGradient>
                  </defs>
                  <path
                    d="M238.8 228.8L252.8 230.3L266.5 227.4L272.1 235.7L273.3 255.6L253.3 256.6L233.3 257.1L233.2 237Z"
                    fill="#3f2610"
                    fillOpacity="0.3"
                    stroke="#3f2610"
                    strokeOpacity="0.3"
                    strokeWidth="8.2"
                    strokeLinejoin="round"
                    style={{ filter: 'blur(3px)' }}
                  />
                  <path
                    d="M238.8 228.8L252.8 230.3L266.5 227.4L269.1 231.8L270.3 248.6L253.3 249.6L236.3 250.1L236.2 233.2Z"
                    fill="url(#kpp3W)"
                    stroke="url(#kpp3W)"
                    strokeWidth="6.1"
                    strokeLinejoin="round"
                  />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="228 203 50 54"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M240.4 224.9A457 457 0 0 0 264.5 223.7Q270 223.2 270.5 228.7L271.4 238.7Q271.9 244.2 266.4 244.6A478 478 0 0 1 240.6 245.9Q235.1 246 235.1 240.5L234.9 230.5Q234.9 225 240.4 224.9Z"
                      fill="url(#kp0mF)"
                      stroke="url(#kp0E)"
                      strokeWidth="1"
                      strokeOpacity="0.6"
                    />
                    <path
                      d="M242.8 227.5A459.7 459.7 0 0 0 262.4 226.6Q266.9 226.2 267.3 230.7L267.7 236.3Q268.1 240.8 263.6 241.1A474.3 474.3 0 0 1 243 242.1Q238.5 242.3 238.4 237.8L238.3 232.1Q238.3 227.6 242.8 227.5Z"
                      fill="url(#kp0De)"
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
                  left: 'calc(50% + 43px)',
                  top: '197px',
                  width: '52px',
                  height: '57px',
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
                  viewBox="273 197 52 57"
                  style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                >
                  <defs>
                    <radialGradient id="kpp4W" gradientUnits="userSpaceOnUse" cx="230" cy="-228" r="486">
                      <stop offset="0.97531" stopColor="#b8894d" />
                      <stop offset="1.00000" stopColor="#9a6f33" />
                    </radialGradient>
                  </defs>
                  <path
                    d="M284 225.7L298.1 225.8L311.4 221.6L317 229.8L319.6 249.7L299.7 252L279.8 253.9L278.4 233.9Z"
                    fill="#3f2610"
                    fillOpacity="0.3"
                    stroke="#3f2610"
                    strokeOpacity="0.3"
                    strokeWidth="8.2"
                    strokeLinejoin="round"
                    style={{ filter: 'blur(3px)' }}
                  />
                  <path
                    d="M284 225.7L298.1 225.8L311.4 221.6L314 226L316.6 242.7L299.7 245L282.8 246.9L281.4 230.1Z"
                    fill="url(#kpp4W)"
                    stroke="url(#kpp4W)"
                    strokeWidth="6.1"
                    strokeLinejoin="round"
                  />
                </svg>

                <span className="cap" style={{ position: 'absolute', inset: '0', display: 'block' }}>
                  <svg
                    aria-hidden="true"
                    viewBox="273 197 52 57"
                    style={{ position: 'absolute', inset: '0', width: '100%', height: '100%', display: 'block', overflow: 'visible' }}
                  >
                    <path
                      className="capface"
                      d="M285.2 221.7A457 457 0 0 0 309.1 218.1Q314.6 217.1 315.6 222.5L317.4 232.3Q318.4 237.7 313 238.7A478 478 0 0 1 287.5 242.5Q282 243.2 281.4 237.7L280.4 227.8Q279.8 222.3 285.2 221.7Z"
                      fill="url(#kp0sF)"
                      stroke="url(#kp0E)"
                      strokeWidth="1"
                      strokeOpacity="1"
                    />
                    <path
                      d="M287.8 224.1A459.7 459.7 0 0 0 307.3 221.2Q311.8 220.4 312.6 224.8L313.6 230.3Q314.4 234.8 309.9 235.5A474.3 474.3 0 0 1 289.5 238.6Q285.1 239.1 284.5 234.7L283.9 229.1Q283.4 224.6 287.8 224.1Z"
                      fill="url(#kp0Di)"
                    />
                  </svg>
                </span>
              </a>
            </nav>
          </section>
        </main>
      </div>
    );
  }
}
