// Canvas board: "Style, phone" (FlowSetupStyleGoldPhone). Drawn at 390 x 844.
import Logic from './logic';
import { to } from '../../../nav';
import { text } from '../../../lib/values';
import OneSign from '../../../art/OneSign';
import './phone.css';

export default class FlowSetupStylePhone extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui flow-setup-style-phone">
        <main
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
                animation: 'breathe--flow-setup-style-phone 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(112% 68% at 100% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--flow-setup-style-phone 10s ease-in-out 2.4s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(66% 31% at 50% 34.5%, rgba(251, 235, 208, 0.210) 0%, rgba(251, 235, 208, 0.203) 8%, rgba(251, 235, 208, 0.182) 18%, rgba(251, 235, 208, 0.153) 29%, rgba(251, 235, 208, 0.117) 41%, rgba(251, 235, 208, 0.081) 53%, rgba(251, 235, 208, 0.049) 65%, rgba(251, 235, 208, 0.024) 77%, rgba(251, 235, 208, 0.007) 89%, rgba(251, 235, 208, 0.000) 100%)',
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

          <ol className="steps" aria-label="Step 3 of 3">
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
                Connect
              </span>
              <span className="bar" aria-hidden="true">
                <i />
              </span>
            </li>
            <li aria-current="step" className="b here">
              <span>Style</span>
              <span className="bar" aria-hidden="true">
                <i className="now" />
              </span>
            </li>
          </ol>

          <a
            className="tool nib"
            href={to('FlowSetupConnect')}
            aria-label="Back"
            style={{ left: '18px', top: '50px', width: '42px', height: '38px' }}
          >
            <svg
              style={{ width: '22px', height: '22px', display: 'block' }}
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
            style={{ right: '18px', top: '50px', width: '42px', height: '38px' }}
          >
            <svg
              style={{ width: '24px', height: '24px', display: 'block' }}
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
              height: '844px',
              flex: 'none',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
            }}
          >
            <div style={{ width: '100%', height: '340px', padding: '172px 24px 0', flex: 'none' }}>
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
                    fontSize: '24px',
                    lineHeight: '37px',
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
                    fontSize: '46px',
                    lineHeight: '56.12px',
                    letterSpacing: '-.035em',
                    wordSpacing: '.06em',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <svg
                    className="level"
                    viewBox="-195 0 390 56.12"
                    style={{
                      position: 'absolute',
                      left: '50%',
                      top: '0',
                      width: '390px',
                      height: '56.12px',
                      translate: '-50% 0',
                      zIndex: '-1',
                      display: 'block',
                      overflow: 'visible',
                    }}
                  >
                    <defs>
                      <linearGradient id="lv" x1="-176" y1="0" x2="176" y2="0" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="#8c6a2b" stopOpacity="0" />
                        <stop offset=".22" stopColor="#8c6a2b" stopOpacity=".7" />
                        <stop offset=".78" stopColor="#8c6a2b" stopOpacity=".7" />
                        <stop offset="1" stopColor="#8c6a2b" stopOpacity="0" />
                      </linearGradient>
                    </defs>
                    <path d="M-176 12.5H176M-176 21.84H176M-176 47H176" fill="none" stroke="url(#lv)" strokeWidth="0.65" />
                  </svg>
                  <span style={{ position: 'relative', display: 'inline-block' }}>
                    <span
                      style={{
                        position: 'absolute',
                        right: '-2.2px',
                        top: '6.5px',
                        width: '0.65px',
                        height: '46.5px',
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
                        width: '40.25px',
                        height: '0',
                        margin: '0 3.4px 0 0px',
                      }}
                    >
                      <svg
                        className="ring"
                        viewBox="-33.9 -33.9 67.8 67.8"
                        style={{
                          position: 'absolute',
                          left: '-13.78px',
                          bottom: '-17.9px',
                          width: '67.8px',
                          height: '67.8px',
                          display: 'block',
                          overflow: 'visible',
                        }}
                      >
                        <path
                          d="M-21.02 -21.02L21.02 21.02M-21.02 21.02L21.02 -21.02M-20 -28.93V28.93M20 -28.93V28.93"
                          fill="none"
                          stroke="#8c6a2b"
                          strokeWidth="0.65"
                          strokeOpacity=".75"
                        />
                        <circle r="22.6" fill="none" stroke="#8c6a2b" strokeWidth="0.65" />
                        <g fill="#fff8ee" stroke="#8c6a2b" strokeWidth="0.59">
                          <circle cx="-20" cy="-20" r="1.15" />
                          <circle cx="-20" cy="20" r="1.15" />
                          <circle cx="20" cy="-20" r="1.15" />
                          <circle cx="20" cy="20" r="1.15" />
                        </g>
                      </svg>
                      <span
                        className="roll"
                        style={{ position: 'absolute', left: '0', bottom: '-6.68px', display: 'block', transformOrigin: '50% 47.06%' }}
                      >
                        <svg
                          viewBox="186 139 646 694"
                          fill="none"
                          aria-hidden="true"
                          style={{
                            display: 'block',
                            width: '40.25px',
                            height: '43.24px',
                            overflow: 'visible',
                            filter: 'drop-shadow(0 2px 2.5px rgba(63, 38, 16, .26))',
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

              <div data-sub="" style={{ padding: '12px 0 0', display: 'flex', justifyContent: 'center' }}>
                <p className="s" style={{ margin: '0', maxWidth: '342px', textWrap: 'balance' }}>
                  Last one: how should I write to you?
                </p>
              </div>
            </div>

            <div
              data-form=""
              style={{ width: '100%', height: '402px', flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center' }}
            >
              <div className="form">
                <div role="radiogroup" aria-label="Reply style" className="field tabs" onKeyDown={v.turn}>
                  <button type="button" role="radio" aria-checked={v.warmOn} tabIndex={v.warmTab} className={v.warm} onClick={v.warmPick}>
                    Warm
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={v.directOn}
                    tabIndex={v.directTab}
                    className={v.direct}
                    onClick={v.directPick}
                  >
                    Direct
                  </button>

                  <button type="button" role="radio" aria-checked={v.deepOn} tabIndex={v.deepTab} className={v.deep} onClick={v.deepPick}>
                    Deep
                  </button>

                  <button type="button" role="radio" aria-checked={v.ownOn} tabIndex={v.ownTab} className={v.own} onClick={v.ownPick}>
                    Custom
                  </button>
                </div>

                <div className="g wide">
                  <div className="w">
                    <span className="t">{text(v.title)}</span>
                    <span className="b">{text(v.sub)}</span>
                  </div>

                  {v.shows ? <div className="bubble s">{text(v.line)}</div> : null}
                  {v.writes ? (
                    <span className="field long">
                      <textarea
                        aria-label="Custom style note"
                        placeholder="Example: Lead with a one-line answer, then 3 crisp action bullets."
                        value={v.note}
                        onChange={v.write}
                      />
                    </span>
                  ) : null}
                </div>

                <p className="b mid">
                  <a className="plain tap" href={to('FlowSetupExtras')}>
                    More options
                  </a>
                </p>
              </div>
            </div>

            <div style={{ position: 'relative', zIndex: '4', width: '342px', maxWidth: 'calc(100% - 48px)', margin: '0', flex: 'none' }}>
              <a className="cta go" href={to('FlowHostHome')}>
                <span className="side" aria-hidden="true" />
                <span className="face">
                  <span>Finish setup</span>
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
