// Canvas board: "Connect, desktop" (FlowSetupConnectGoldDesktop). Drawn at 1440 x 900.
import Logic from './logic';
import { to } from '../../../nav';
import OneSign from '../../../art/OneSign';
import './desktop.css';

export default class FlowSetupConnectDesktop extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui flow-setup-connect-desktop">
        <main
          style={{
            width: '100%',
            minWidth: '760px',
            minHeight: 'max(540px, 100vh)',
            padding: '0',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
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
                animation: 'breathe--flow-setup-connect-desktop 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 90% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--flow-setup-connect-desktop 10s ease-in-out 2.4s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(560px 340px at 50% calc(50% - 150px), rgba(251, 235, 208, 0.210) 0%, rgba(251, 235, 208, 0.203) 8%, rgba(251, 235, 208, 0.182) 18%, rgba(251, 235, 208, 0.153) 29%, rgba(251, 235, 208, 0.117) 41%, rgba(251, 235, 208, 0.081) 53%, rgba(251, 235, 208, 0.049) 65%, rgba(251, 235, 208, 0.024) 77%, rgba(251, 235, 208, 0.007) 89%, rgba(251, 235, 208, 0.000) 100%)',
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

          <ol className="steps" aria-label="Step 2 of 3">
            <li className="b">
              <span>
                <svg
                  className=""
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m5 12.5 4.6 4.5L19 7.5" />
                </svg>
                Name
              </span>
              <span className="bar" aria-hidden="true">
                <i />
              </span>
            </li>
            <li aria-current="step" className="b here">
              <span>Connect</span>
              <span className="bar" aria-hidden="true">
                <i className="now" />
              </span>
            </li>
            <li className="b">
              <span>Style</span>
              <span className="bar" aria-hidden="true" />
            </li>
          </ol>

          <a
            className="tool nib"
            href={to('FlowSetupName')}
            aria-label="Back"
            style={{ left: '36px', top: '32px', width: '52px', height: '48px' }}
          >
            <svg
              style={{ width: '26px', height: '26px', display: 'block' }}
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m14.5 5.5-6.5 6.5 6.5 6.5" />
            </svg>
          </a>

          <a
            className="tool nib"
            href="#account"
            aria-label="Account actions"
            style={{ right: '36px', top: '32px', width: '52px', height: '48px' }}
          >
            <svg
              style={{ width: '28px', height: '28px', display: 'block' }}
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M5.5 12h.01M12 12h.01M18.5 12h.01" strokeWidth="3.2" />
            </svg>
          </a>

          <div
            className="frame"
            style={{
              position: 'relative',
              zIndex: '3',
              width: '100%',
              height: '600px',
              flex: 'none',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
            }}
          >
            <div style={{ width: '100%', height: '224px', padding: '0px 24px 0', flex: 'none' }}>
              <h1
                aria-label="Set up One"
                style={{
                  position: 'relative',
                  zIndex: '0',
                  margin: '0',
                  flex: 'none',
                  fontWeight: '700',
                  color: '#1d1d1f',
                  textAlign: 'center',
                }}
              >
                <span
                  aria-hidden="true"
                  className="draft"
                  style={{
                    display: 'block',
                    width: 'fit-content',
                    margin: '0 auto',
                    fontSize: '36px',
                    lineHeight: '51px',
                    letterSpacing: '-.4px',
                    wordSpacing: '3px',
                  }}
                >
                  Set up
                </span>

                <span
                  aria-hidden="true"
                  className="word"
                  style={{
                    position: 'relative',
                    display: 'block',
                    fontSize: '64px',
                    lineHeight: '78.08px',
                    letterSpacing: '-.035em',
                    wordSpacing: '.06em',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <svg
                    className="level"
                    viewBox="-380 0 760 78.08"
                    style={{
                      position: 'absolute',
                      left: '50%',
                      top: '0',
                      width: '760px',
                      height: '78.08px',
                      translate: '-50% 0',
                      zIndex: '-1',
                      display: 'block',
                      overflow: 'visible',
                    }}
                  >
                    <defs>
                      <linearGradient id="lv" x1="-360" y1="0" x2="360" y2="0" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="#8c6a2b" stopOpacity="0" />
                        <stop offset=".22" stopColor="#8c6a2b" stopOpacity=".7" />
                        <stop offset=".78" stopColor="#8c6a2b" stopOpacity=".7" />
                        <stop offset="1" stopColor="#8c6a2b" stopOpacity="0" />
                      </linearGradient>
                    </defs>
                    <path d="M-360 17H360M-360 30H360M-360 65H360" fill="none" stroke="url(#lv)" strokeWidth="0.75" />
                  </svg>
                  <span style={{ position: 'relative', display: 'inline-block' }}>
                    <span
                      style={{
                        position: 'absolute',
                        right: '-3.06px',
                        top: '8.65px',
                        width: '0.75px',
                        height: '64.7px',
                        background:
                          'linear-gradient(180deg, rgba(140, 106, 43, 0), rgba(140, 106, 43, .8) 25%, rgba(140, 106, 43, .8) 75%, rgba(140, 106, 43, 0))',
                        display: 'block',
                      }}
                    />
                    <span
                      style={{
                        position: 'relative',
                        zIndex: '1',
                        display: 'inline-block',
                        width: '56px',
                        height: '0',
                        margin: '0 4.73px 0 0px',
                      }}
                    >
                      <svg
                        className="ring"
                        viewBox="-47.17 -47.17 94.33 94.33"
                        style={{
                          position: 'absolute',
                          left: '-19.17px',
                          bottom: '-24.9px',
                          width: '94.33px',
                          height: '94.33px',
                          display: 'block',
                          overflow: 'visible',
                        }}
                      >
                        <path
                          d="M-29.24 -29.24L29.24 29.24M-29.24 29.24L29.24 -29.24M-27.83 -40.25V40.25M27.83 -40.25V40.25"
                          fill="none"
                          stroke="#8c6a2b"
                          strokeWidth="0.75"
                          strokeOpacity=".75"
                        />
                        <circle r="31.44" fill="none" stroke="#8c6a2b" strokeWidth="0.75" />
                        <g fill="#fff8ee" stroke="#8c6a2b" strokeWidth="0.67">
                          <circle cx="-27.83" cy="-27.83" r="1.6" />
                          <circle cx="-27.83" cy="27.83" r="1.6" />
                          <circle cx="27.83" cy="-27.83" r="1.6" />
                          <circle cx="27.83" cy="27.83" r="1.6" />
                        </g>
                      </svg>
                      <span
                        className="roll"
                        style={{ position: 'absolute', left: '0', bottom: '-9.29px', display: 'block', transformOrigin: '50% 47.06%' }}
                      >
                        <svg
                          viewBox="186 139 646 694"
                          fill="none"
                          aria-hidden="true"
                          style={{
                            display: 'block',
                            width: '56.00px',
                            height: '60.16px',
                            overflow: 'visible',
                            filter: 'drop-shadow(0 2.78px 3.48px rgba(63, 38, 16, .26))',
                          }}
                        >
                          <OneSign />
                        </svg>
                      </span>
                    </span>
                    <span className="draft">ne</span>
                  </span>
                </span>
              </h1>

              <div data-sub="" style={{ padding: '14px 0 0', display: 'flex', justifyContent: 'center' }}>
                <p className="s" style={{ margin: '0', maxWidth: '480px', textWrap: 'balance' }}>
                  Connect an app and I can start helping. All of it is optional.
                </p>
              </div>
            </div>

            <div
              data-form=""
              style={{ width: '100%', height: '304px', flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center' }}
            >
              <div className="form">
                <div className="rows">
                  <button className="two" type="button" aria-pressed={v.mail} onClick={v.mailFlip}>
                    <svg
                      className="i"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path className="a" d="m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7" />
                      <rect x="2" y="4" width="20" height="16" rx="2" />
                    </svg>
                    <span className="w">
                      <span className="up">
                        <span className="t">Mail</span>
                        <span className="state b">
                          {v.mail ? (
                            <>
                              <svg
                                className=""
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="m5 12.5 4.6 4.5L19 7.5" />
                              </svg>
                              Connected
                            </>
                          ) : null}
                          {v.mailNo ? (
                            <span className="more">
                              Connect
                              <svg
                                className=""
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />
                              </svg>
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="b">See which emails need a reply.</span>
                    </span>
                  </button>

                  <button className="two" type="button" aria-pressed={v.cal} onClick={v.calFlip}>
                    <svg
                      className="i"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M8 2v3" />
                      <path d="M16 2v3" />
                      <rect x="3" y="3" width="18" height="18" rx="2" />
                      <path d="M3 9h18" />
                      <path className="a" d="M8 13h.01" />
                      <path className="a" d="M12 13h.01" />
                      <path className="a" d="M16 13h.01" />
                      <path className="a" d="M8 17h.01" />
                      <path className="a" d="M12 17h.01" />
                      <path className="a" d="M16 17h.01" />
                    </svg>
                    <span className="w">
                      <span className="up">
                        <span className="t">Calendar</span>
                        <span className="state b">
                          {v.cal ? (
                            <>
                              <svg
                                className=""
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="m5 12.5 4.6 4.5L19 7.5" />
                              </svg>
                              Connected
                            </>
                          ) : null}
                          {v.calNo ? (
                            <span className="more">
                              Connect
                              <svg
                                className=""
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />
                              </svg>
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="b">See your week and find open time.</span>
                    </span>
                  </button>

                  <button className="two" type="button" aria-pressed={v.card} onClick={v.cardFlip}>
                    <svg
                      className="i"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path
                        className="a"
                        d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"
                      />
                      <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
                    </svg>
                    <span className="w">
                      <span className="up">
                        <span className="t">Finance</span>
                        <span className="state b">
                          {v.card ? (
                            <>
                              <svg
                                className=""
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="m5 12.5 4.6 4.5L19 7.5" />
                              </svg>
                              Connected
                            </>
                          ) : null}
                          {v.cardNo ? (
                            <span className="more">
                              Connect
                              <svg
                                className=""
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />
                              </svg>
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="b">Follow your accounts and spending.</span>
                    </span>
                  </button>

                  <button className="two" type="button" aria-pressed={v.people} onClick={v.peopleFlip}>
                    <svg
                      className="i"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M18 21a8 8 0 0 0-16 0" />
                      <circle cx="10" cy="8" r="5" />
                      <path className="a" d="M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3" />
                    </svg>
                    <span className="w">
                      <span className="up">
                        <span className="t">Contacts</span>
                        <span className="state b">
                          {v.people ? (
                            <>
                              <svg
                                className=""
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.4"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="m5 12.5 4.6 4.5L19 7.5" />
                              </svg>
                              Connected
                            </>
                          ) : null}
                          {v.peopleNo ? (
                            <span className="more">
                              Connect
                              <svg
                                className=""
                                aria-hidden="true"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              >
                                <path d="m9.5 5.5 6.5 6.5-6.5 6.5" />
                              </svg>
                            </span>
                          ) : null}
                        </span>
                      </span>
                      <span className="b">Find people you know on One.</span>
                    </span>
                  </button>
                </div>
              </div>
            </div>

            <div style={{ position: 'relative', zIndex: '4', width: '480px', maxWidth: 'calc(100% - 48px)', margin: '0', flex: 'none' }}>
              <a className="cta go" href={to('FlowSetupStyle')}>
                <span className="side" aria-hidden="true" />
                <span className="face">
                  <span>Continue</span>
                  <svg
                    className="arr"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M4 12h15M13 5l7 7-7 7" />
                  </svg>
                </span>
              </a>
            </div>
          </div>
        </main>
      </div>
    );
  }
}
