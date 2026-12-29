// Canvas board: "Review previous logins, desktop" (FlowReviewLoginsGoldDesktop). Drawn at 1440 x 900.
import Logic from './logic';
import { to } from '../../../nav';
import { text } from '../../../lib/values';
import OneSign from '../../../art/OneSign';
import './desktop.css';

export default class FlowReviewLoginsDesktop extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui flow-review-logins-desktop">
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
                animation: 'breathe--flow-review-logins-desktop 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 90% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--flow-review-logins-desktop 10s ease-in-out 2.4s infinite alternate',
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

          <a
            className="tool nib"
            href={to('FlowNumberLinked')}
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

          {v.toast ? (
            <div className="note toast now" role="status">
              <svg
                className="i"
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="12" cy="12" r="10" />
                <path className="a" d="m16 9-5.5 5.5L8 12" />
              </svg>
              <span className="t">{text(v.toast)}</span>
            </div>
          ) : null}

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
                aria-label="Review previous logins"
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
                  Review previous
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
                        left: '0',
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
                    <span className="draft">l</span>
                    <span
                      style={{
                        position: 'relative',
                        zIndex: '1',
                        display: 'inline-block',
                        width: '56px',
                        height: '0',
                        margin: '0 4.73px 0 4.73px',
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
                    <span className="draft">gins</span>
                  </span>
                </span>
              </h1>

              <div data-sub="" style={{ padding: '14px 0 0', display: 'flex', justifyContent: 'center' }}>
                <p className="s" style={{ margin: '0', maxWidth: '480px', textWrap: 'balance' }}>
                  Browsers signed in to your previous account.
                  <span className="t who">
                    <svg
                      className="i small"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <circle className="a" cx="12" cy="8" r="5" />
                      <path d="M20 21a8 8 0 0 0-16 0" />
                    </svg>
                    <span>y••@one.example</span>
                  </span>
                </p>
              </div>
            </div>

            <div
              data-form=""
              style={{ width: '100%', height: '304px', flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center' }}
            >
              <div className="form">
                <div className="g">
                  <div className="top b">
                    <span className="t">Web browsers</span>
                    <span role="status" className={v.countLook}>
                      {text(v.count)}
                    </span>
                  </div>

                  <div className="rows">
                    {v.a ? (
                      <div className="two">
                        <svg
                          className="i"
                          aria-hidden="true"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <rect x="2" y="4" width="20" height="16" rx="2" />
                          <path className="a" d="M14 4v4" />
                          <path className="a" d="M18 4v4" />
                          <path className="a" d="M2 8h20" />
                        </svg>
                        <span className="w">
                          <span className="t">Chrome on Windows</span>
                          <span className="b">Active, used 2 minutes ago</span>
                        </span>
                        <button
                          type="button"
                          className="tool in"
                          aria-label="Sign out Chrome on Windows, used 2 minutes ago"
                          onClick={v.aOut}
                        >
                          <svg
                            className="i"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path className="a" d="m16 17 5-5-5-5" />
                            <path className="a" d="M21 12H9" />
                            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                          </svg>
                        </button>
                      </div>
                    ) : null}

                    {v.b ? (
                      <div className="two">
                        <svg
                          className="i"
                          aria-hidden="true"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <rect x="2" y="4" width="20" height="16" rx="2" />
                          <path className="a" d="M14 4v4" />
                          <path className="a" d="M18 4v4" />
                          <path className="a" d="M2 8h20" />
                        </svg>
                        <span className="w">
                          <span className="t">Chrome on Windows</span>
                          <span className="b">Active, used 8 minutes ago</span>
                        </span>
                        <button
                          type="button"
                          className="tool in"
                          aria-label="Sign out Chrome on Windows, used 8 minutes ago"
                          onClick={v.bOut}
                        >
                          <svg
                            className="i"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path className="a" d="m16 17 5-5-5-5" />
                            <path className="a" d="M21 12H9" />
                            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                          </svg>
                        </button>
                      </div>
                    ) : null}

                    {v.none ? <div className="two s mid">No browsers are signed in.</div> : null}
                  </div>
                </div>
              </div>
            </div>

            <div style={{ position: 'relative', zIndex: '4', width: '480px', maxWidth: 'calc(100% - 48px)', margin: '0', flex: 'none' }}>
              <div className={v.ready}>
                <button type="button" className="cta wait" aria-disabled="true" onClick={v.ask}>
                  <span className="side" aria-hidden="true" />
                  <span className="face">
                    <span>Sign out all browsers</span>
                  </span>
                </button>

                <button type="button" className="cta go" onClick={v.all}>
                  <span className="side" aria-hidden="true" />
                  <span className="face">
                    <span>Sign out all browsers</span>
                  </span>
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }
}
