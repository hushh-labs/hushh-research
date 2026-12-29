// Canvas board: "Choose your AI, phone" (FlowHostAiGoldPhone). Drawn at 390 x 844.
import Logic from './logic';
import { to } from '../../../nav';
import { text } from '../../../lib/values';
import OneSign from '../../../art/OneSign';
import './phone.css';

export default class FlowHostAiPhone extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui flow-host-ai-phone">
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
                animation: 'breathe--flow-host-ai-phone 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(112% 68% at 100% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--flow-host-ai-phone 10s ease-in-out 2.4s infinite alternate',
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

          <div className="steps" role="img" aria-label="Step 2 of 4">
            <div className="b here">
              <span>Step 2 of 4</span>
              <span className="bars">
                <span className="bar">
                  <i />
                </span>
                <span className="bar">
                  <i className="now" />
                </span>
                <span className="bar" />
                <span className="bar" />
              </span>
            </div>
          </div>

          <a
            className="tool nib"
            href={to('FlowHostHome')}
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
                aria-label="Choose your AI"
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
                  Choose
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
                        left: '0',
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
                    <span className="draft">y</span>
                    <span
                      style={{
                        position: 'relative',
                        zIndex: '1',
                        display: 'inline-block',
                        width: '40.25px',
                        height: '0',
                        margin: '0 3.4px 0 3.4px',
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
                    <span className="draft">ur AI</span>
                  </span>
                </span>
              </h1>

              <div data-sub="" style={{ padding: '12px 0 0', display: 'flex', justifyContent: 'center' }}>
                <p className="s" style={{ margin: '0', maxWidth: '342px', textWrap: 'balance' }}>
                  Built-in AI works right away. You can also use your own key.
                </p>
              </div>
            </div>

            <div
              data-form=""
              style={{ width: '100%', height: '402px', flex: 'none', display: 'flex', flexDirection: 'column', alignItems: 'center' }}
            >
              <div className="form">
                <button type="button" className={v.ours} role="radio" aria-checked={v.oursOn} tabIndex={v.oursTab} onClick={v.oursPick}>
                  <svg
                    className="i"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 20v2" />
                    <path d="M12 2v2" />
                    <path d="M17 20v2" />
                    <path d="M17 2v2" />
                    <path d="M2 12h2" />
                    <path d="M2 17h2" />
                    <path d="M2 7h2" />
                    <path d="M20 12h2" />
                    <path d="M20 17h2" />
                    <path d="M20 7h2" />
                    <path d="M7 20v2" />
                    <path d="M7 2v2" />
                    <rect x="4" y="4" width="16" height="16" rx="2" />
                    <rect className="a" x="8" y="8" width="8" height="8" rx="1" />
                  </svg>
                  <span className="w">
                    <span className="t">Built-in AI</span>
                    <span className="b">Works right away.</span>
                  </span>
                  <span className="dot" aria-hidden="true">
                    <svg
                      className=""
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="m5 12.5 4.6 4.5L19 7.5" />
                    </svg>
                  </span>
                </button>

                <div className="g wide">
                  <div className="top b">
                    <span className="t">Or use your own key</span>
                    <span role="status" className={v.saysLook}>
                      {text(v.says)}
                    </span>
                  </div>

                  <div role="radiogroup" aria-label="Use your own key" className="field tabs" onKeyDown={v.turn}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={v.geminiOn}
                      tabIndex={v.geminiTab}
                      className={v.gemini}
                      onClick={v.geminiPick}
                    >
                      Gemini
                    </button>

                    <button
                      type="button"
                      role="radio"
                      aria-checked={v.openaiOn}
                      tabIndex={v.openaiTab}
                      className={v.openai}
                      onClick={v.openaiPick}
                    >
                      OpenAI
                    </button>

                    <button
                      type="button"
                      role="radio"
                      aria-checked={v.claudeOn}
                      tabIndex={v.claudeTab}
                      className={v.claude}
                      onClick={v.claudePick}
                    >
                      Claude
                    </button>
                  </div>

                  {v.mine ? (
                    <span className={`${v.box ?? ''} say`}>
                      <svg
                        className="i"
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" />
                        <circle className="a" cx="16.5" cy="7.5" r=".5" fill="currentColor" />
                      </svg>
                      <input
                        type={v.kind}
                        autoComplete="off"
                        spellCheck="false"
                        placeholder={v.hint}
                        aria-label={v.hint}
                        value={v.key}
                        onChange={v.type}
                      />
                      <button type="button" className="tool in" aria-label="Show key" aria-pressed={v.open} onClick={v.see}>
                        <svg
                          className="i"
                          aria-hidden="true"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                          <circle className="a" cx="12" cy="12" r="3" />
                        </svg>
                      </button>
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            <div style={{ position: 'relative', zIndex: '4', width: '342px', maxWidth: 'calc(100% - 48px)', margin: '0', flex: 'none' }}>
              <div className={v.ready}>
                <button type="button" className="cta wait" aria-disabled="true" onClick={v.ask}>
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
                </button>

                <a className="cta go" href={to('FlowHostYourCall')}>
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
          </div>
        </main>
      </div>
    );
  }
}
