// Canvas board: "Optional email backup, desktop" (FlowEmailBackupGoldDesktop). Drawn at 1440 x 900.
import Logic from './logic';
import { to } from '../../../nav';
import OneSign from '../../../art/OneSign';
import './desktop.css';

export default class FlowEmailBackupDesktop extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui flow-email-backup-desktop">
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
                animation: 'breathe--flow-email-backup-desktop 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 90% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--flow-email-backup-desktop 10s ease-in-out 2.4s infinite alternate',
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

          <div
            className="frame"
            aria-hidden="true"
            inert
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
                aria-label="Welcome to One, Aarav"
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
                  Welcome to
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
                    <span className="draft">ne, Aarav.</span>
                  </span>
                </span>
              </h1>

              <div data-sub="" style={{ padding: '14px 0 0', display: 'flex', justifyContent: 'center' }}>
                <p className="s" style={{ margin: '0', maxWidth: '480px', textWrap: 'balance' }}>
                  Bring your people along, whenever you’re ready.
                </p>
              </div>
            </div>

            <div
              data-form=""
              style={{ width: '100%', height: '304px', flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center' }}
            >
              <div className="form">
                <div className="rows">
                  <a className="two" tabIndex="-1" href="#manage">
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
                      <span className="t">Contacts</span>
                      <span className="b">See who’s in your shared circle.</span>
                    </span>
                    <svg
                      className="end"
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
                  </a>

                  <a className="two" tabIndex="-1" href="#choose">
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
                        d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5"
                      />
                    </svg>
                    <span className="w">
                      <span className="t">Trusted</span>
                      <span className="b">Choose the people closest to you.</span>
                    </span>
                    <svg
                      className="end"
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
                  </a>

                  <a className="two" tabIndex="-1" href="#invite">
                    <svg
                      className="i"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M2 21a8 8 0 0 1 13.292-6" />
                      <circle cx="10" cy="8" r="5" />
                      <path className="a" d="M19 16v6" />
                      <path className="a" d="M22 19h-6" />
                    </svg>
                    <span className="w">
                      <span className="t">Invite someone</span>
                      <span className="b">Bring someone new to One.</span>
                    </span>
                    <svg
                      className="end"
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
                  </a>

                  <a className="two" tabIndex="-1" href="#google">
                    <svg className="i" aria-hidden="true" viewBox="-2 -2 28 28">
                      <path
                        fill="#4285F4"
                        d="M22.6 12.2c0-.8-.1-1.5-.2-2.2H12v4.3h5.9a5.1 5.1 0 0 1-2.2 3.3v2.8h3.6c2.1-1.9 3.3-4.8 3.3-8.2z"
                      />
                      <path fill="#34A853" d="M12 23c3 0 5.5-1 7.3-2.6l-3.6-2.8a6.7 6.7 0 0 1-9.9-3.5H2.1v2.9A11 11 0 0 0 12 23z" />
                      <path fill="#FBBC05" d="M5.8 14.1a6.6 6.6 0 0 1 0-4.2V7H2.1a11 11 0 0 0 0 10z" />
                      <path fill="#EA4335" d="M12 5.4c1.6 0 3.1.6 4.2 1.6l3.2-3.1A11 11 0 0 0 2.1 7l3.7 2.9A6.6 6.6 0 0 1 12 5.4z" />
                    </svg>
                    <span className="w">
                      <span className="t">Google Contacts</span>
                      <span className="b">Find people you already know.</span>
                    </span>
                    <svg
                      className="end"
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
                  </a>
                </div>
              </div>
            </div>

            <div style={{ position: 'relative', zIndex: '4', width: '480px', maxWidth: 'calc(100% - 48px)', margin: '0', flex: 'none' }}>
              <a tabIndex="-1" className="cta go" href="#one">
                <span className="side" aria-hidden="true" />
                <span className="face">
                  <span>Continue to One</span>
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

          <div
            className="veil"
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: '0',
              zIndex: '6',
              background: 'linear-gradient(180deg, rgba(245, 240, 231, .8) 0%, rgba(234, 227, 214, .84) 100%)',
            }}
          />

          <div
            className="frame"
            style={{
              position: 'absolute',
              zIndex: '7',
              left: '0',
              right: '0',
              top: '0',
              bottom: '0',
              margin: 'auto',
              height: '600px',
              pointerEvents: 'none',
            }}
          >
            <section className="pop sheet" role="dialog" aria-modal="true" aria-labelledby="eb">
              <a
                className="tool"
                aria-label="Close"
                href={to('Flow9Contacts')}
                style={{ position: 'absolute', right: '20px', top: '22px', width: '44px', height: '44px' }}
              >
                <svg
                  className="end shut"
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m6 6 12 12M18 6 6 18" />
                </svg>
              </a>

              <div className="head">
                <h2 id="eb">Optional email backup</h2>
                <p className="s">Push alerts are on. Email is extra.</p>
              </div>

              <div className="rows">
                <div>
                  <svg
                    className="i"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path className="a" d="M10.268 21a2 2 0 0 0 3.464 0" />
                    <path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" />
                  </svg>
                  <span className="w">
                    <span className="t" id="act">
                      Action and request reminders
                    </span>
                  </span>
                  <button type="button" role="switch" aria-labelledby="act" aria-checked={v.act} className={v.actRail} onClick={v.actFlip}>
                    <i>
                      <svg
                        className=""
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m5 12.5 4.6 4.5L19 7.5" />
                      </svg>
                    </i>
                  </button>
                </div>

                <div>
                  <svg
                    className="i"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5" />
                    <path className="a" d="M9 18h6" />
                    <path className="a" d="M10 22h4" />
                  </svg>
                  <span className="w">
                    <span className="t" id="tips">
                      Tips and follow-ups
                    </span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-labelledby="tips"
                    aria-checked={v.tips}
                    className={v.tipsRail}
                    onClick={v.tipsFlip}
                  >
                    <i>
                      <svg
                        className=""
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m5 12.5 4.6 4.5L19 7.5" />
                      </svg>
                    </i>
                  </button>
                </div>

                <div>
                  <svg
                    className="i"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path className="a" d="M15 18h-5" />
                    <path className="a" d="M18 14h-8" />
                    <path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-4 0v-9a2 2 0 0 1 2-2h2" />
                    <rect className="a" width="8" height="4" x="10" y="6" rx="1" />
                  </svg>
                  <span className="w">
                    <span className="t" id="news">
                      Product updates and digests
                    </span>
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-labelledby="news"
                    aria-checked={v.news}
                    className={v.newsRail}
                    onClick={v.newsFlip}
                  >
                    <i>
                      <svg
                        className=""
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m5 12.5 4.6 4.5L19 7.5" />
                      </svg>
                    </i>
                  </button>
                </div>

                <a href="#email">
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
                    <span className="t">Email settings</span>
                  </span>
                  <svg
                    className="end"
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
                </a>
              </div>

              <div className="keys">
                <a className="cta rose" href={to('Flow9Contacts')}>
                  <span className="side" aria-hidden="true" />
                  <span className="face">
                    <span>Keep push only</span>
                  </span>
                </a>

                <div className={v.ready}>
                  <button type="button" className="cta wait" aria-disabled="true" onClick={v.ask}>
                    <span className="side" aria-hidden="true" />
                    <span className="face">
                      <span>Save choices</span>
                    </span>
                  </button>

                  <a className="cta go" href={to('Flow9Contacts')}>
                    <span className="side" aria-hidden="true" />
                    <span className="face">
                      <span>Save choices</span>
                    </span>
                  </a>
                </div>
              </div>
            </section>
          </div>
        </main>
      </div>
    );
  }
}
