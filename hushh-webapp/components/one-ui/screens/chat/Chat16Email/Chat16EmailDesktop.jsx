// Canvas board: "Chat 16, desktop: Email draft" (Chat16EmailDesktop). Drawn at 1440 x 900.
import Logic from './logic.desktop';
import { to } from '../../../nav';
import OneSign from '../../../art/OneSign';
import './desktop.css';

export default class Chat16EmailDesktop extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui chat16-email-desktop">
        <main
          className={`app ${v.mood ?? ''}`}
          ref={v.here}
          onClick={v.leave}
          style={{ width: '100%', minWidth: '820px', height: '100vh', minHeight: '480px' }}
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
                  'radial-gradient(70% 78% at 10% -6%, rgba(243, 233, 216, 0.300) 0%, rgba(243, 233, 216, 0.289) 8%, rgba(243, 233, 216, 0.261) 18%, rgba(243, 233, 216, 0.219) 29%, rgba(243, 233, 216, 0.168) 41%, rgba(243, 233, 216, 0.115) 53%, rgba(243, 233, 216, 0.069) 65%, rgba(243, 233, 216, 0.035) 77%, rgba(243, 233, 216, 0.011) 89%, rgba(243, 233, 216, 0.000) 100%)',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 90% -6%, rgba(241, 236, 227, 0.300) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0.000) 100%)',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(560px 340px at 50% calc(50% - 150px), rgba(251, 235, 208, 0.210) 0%, rgba(251, 235, 208, 0.202) 8%, rgba(251, 235, 208, 0.183) 18%, rgba(251, 235, 208, 0.153) 29%, rgba(251, 235, 208, 0.118) 41%, rgba(251, 235, 208, 0.080) 53%, rgba(251, 235, 208, 0.048) 65%, rgba(251, 235, 208, 0.025) 77%, rgba(251, 235, 208, 0.008) 89%, rgba(251, 235, 208, 0.000) 100%)',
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

          <h1 className="sr">Chat with One</h1>

          <header className="top">
            <a className="cap2 nib l" href={to('Chat02History')} aria-label="Your chats">
              <svg
                className="ic"
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M4.5 8.5h15M4.5 15.5h9.5" />
              </svg>
              <span className="tip u" aria-hidden="true">
                Your chats
              </span>
            </a>

            <div className="who">
              <a className="name" href={to('Chat07Activity')} aria-label="One. See what it has done">
                <i aria-hidden="true">
                  <svg viewBox="186 139 646 694" fill="none">
                    <OneSign />
                  </svg>
                </i>
                <span className="draft" aria-hidden="true">
                  ne
                </span>
                <span className="tip s" aria-hidden="true">
                  What One did
                </span>
              </a>

              <a className="run" href={to('Chat03Model')} aria-label="One is ready. Model: Gemini Helium. Change it">
                <span className="led" aria-hidden="true" />
                <span>Ready</span>
                <span className="gap" aria-hidden="true" />
                <b>Gemini Helium</b>
                <svg
                  className="ic"
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </a>
            </div>

            <a className="cap2 nib r" href="#account" aria-label="Your account, Aarav">
              <span>A</span>
              <span className="tip u e" aria-hidden="true">
                Your account
              </span>
            </a>
          </header>

          <section className="thread end" aria-label="Conversation" onClick={v.tap}>
            <div className="col">
              <p className="you older" style={{ maxWidth: '512px' }}>
                Draft an email to Sam about the project sync.
                <span className="acts youacts old" role="group" aria-label="Actions for your message" onClick={v.acted}>
                  <button type="button" data-do="copy" aria-label="Copy">
                    <svg
                      className="ic"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />{' '}
                      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                    </svg>
                    <svg
                      className="ic ok"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                    <span className="tip" aria-hidden="true">
                      Copy
                    </span>
                  </button>
                  <button type="button" data-do="quote" aria-label="Reply" aria-pressed="false" data-say="Draft an email to Sam">
                    <svg
                      className="ic"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M20 18v-2a4 4 0 0 0-4-4H4" /> <path d="m9 17-5-5 5-5" />
                    </svg>
                    <span className="tip" aria-hidden="true">
                      Reply
                    </span>
                  </button>
                  <button type="button" data-do="trash" aria-label="Delete">
                    <svg
                      className="ic"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M10 11v6" /> <path d="M14 11v6" /> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /> <path d="M3 6h18" />{' '}
                      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    </svg>
                    <span className="tip" aria-hidden="true">
                      Delete
                    </span>
                  </button>
                </span>
              </p>

              <ol className="steps one">
                <li className={`step short tooled ${v.usedCls ?? ''}`}>
                  <div className="top2">
                    <button type="button" className="trace" aria-expanded={v.usedIs} onClick={v.foldUsed}>
                      <svg
                        className="ic"
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z" />
                      </svg>
                      <span>Used Gmail, 1.1 s</span>
                      <svg
                        className="ic"
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                    </button>
                  </div>

                  {v.usedOpen ? (
                    <div className="what">
                      <p className="tool">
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
                        <b>Gmail</b>
                        <span>opened a draft for Sam</span>
                      </p>
                    </div>
                  ) : null}
                </li>
              </ol>

              <div className="says">
                <p className="sw">
                  <span className="s0">
                    {'Nothing is sent yet. Press '}
                    <b>Save to Gmail Drafts</b>
                    {' to keep this draft.'}
                  </span>
                  <span className="s1">Your draft is in Gmail now. Nothing was sent.</span>
                  <span className="s2">Your email is on its way to Sam.</span>
                  <span className="s3">I dropped the draft. Nothing was sent.</span>
                </p>

                <section className={`panel card ml ${v.ml ?? ''}`} ref={v.card} aria-label="Email to check, to Sam">
                  <div className="hd">
                    <span className="tile" aria-hidden="true">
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
                    </span>
                    <div className="tx">
                      <div className="ln">
                        <b className="big">Email to Sam</b>
                        <span className="pill soft st care">Not sent yet</span>
                      </div>
                      <span className="sw dim">
                        <span className="s0">Check it before you send it.</span>
                        <span className="s1">You can change it in Gmail.</span>
                        <span className="s2">You can still undo it.</span>
                        <span className="s3">Undo brings it back.</span>
                      </span>
                    </div>
                    <button type="button" className="cap2 nib" aria-label="Close the draft" onClick={v.mlNo}>
                      <svg
                        className="ic"
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M18 6 6 18" /> <path d="m6 6 12 12" />
                      </svg>
                    </button>
                  </div>

                  <div className="bd">
                    <div className="field paper" inert={v.shut != null && v.shut !== false}>
                      <div className="ro">
                        <label htmlFor="mlto">To</label>
                        <input id="mlto" type="email" defaultValue="sam@example.com" autoComplete="off" />
                        <button type="button" className="plain cc" aria-label="Add CC or BCC" aria-expanded={v.ccOn} onClick={v.cc}>
                          Add CC or BCC
                        </button>
                      </div>

                      <div className="ro xcc">
                        <label htmlFor="mlcc">CC</label>
                        <input id="mlcc" type="email" ref={v.ccBox} placeholder="Gets a copy" autoComplete="off" />
                      </div>

                      <div className="ro xcc">
                        <label htmlFor="mlbcc">BCC</label>
                        <input id="mlbcc" type="email" placeholder="Gets a hidden copy" autoComplete="off" />
                      </div>

                      <div className="ro">
                        <label htmlFor="mlsub">Subject</label>
                        <input id="mlsub" type="text" defaultValue="Project Sync" autoComplete="off" />
                      </div>

                      <div
                        className="txt"
                        ref={v.box}
                        data-copy=""
                        suppressContentEditableWarning
                        contentEditable="true"
                        role="textbox"
                        aria-multiline="true"
                        aria-label="Text of the email"
                        onKeyUp={v.look}
                        onMouseUp={v.look}
                      >
                        <div>Hi Sam,</div>
                        <div>{'Can we meet tomorrow at 3 PM?'}</div>
                      </div>

                      <div className="tools" role="toolbar" aria-label="Format">
                        <button
                          type="button"
                          className="tl"
                          aria-label="Bold"
                          aria-pressed={v.boldOn}
                          onMouseDown={v.hold}
                          onClick={v.bold}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Bold
                          </span>
                        </button>
                        <button
                          type="button"
                          className="tl"
                          aria-label="Italic"
                          aria-pressed={v.italicOn}
                          onMouseDown={v.hold}
                          onClick={v.italic}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <line x1="19" x2="10" y1="4" y2="4" /> <line x1="14" x2="5" y1="20" y2="20" />{' '}
                            <line x1="15" x2="9" y1="4" y2="20" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Italic
                          </span>
                        </button>
                        <button
                          type="button"
                          className="tl"
                          aria-label="Underline"
                          aria-pressed={v.underOn}
                          onMouseDown={v.hold}
                          onClick={v.under}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M6 4v6a6 6 0 0 0 12 0V4" /> <line x1="4" x2="20" y1="20" y2="20" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Underline
                          </span>
                        </button>
                        <i />
                        <button
                          type="button"
                          className="tl"
                          aria-label="Heading"
                          aria-pressed={v.headOn}
                          onMouseDown={v.hold}
                          onClick={v.head}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M18 20V4" /> <path d="M6 12h12" /> <path d="M6 20V4" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Heading
                          </span>
                        </button>
                        <button
                          type="button"
                          className="tl"
                          aria-label="Bullets"
                          aria-pressed={v.bulletsOn}
                          onMouseDown={v.hold}
                          onClick={v.bullets}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M3 5h.01" /> <path d="M3 12h.01" /> <path d="M3 19h.01" /> <path d="M8 5h13" /> <path d="M8 12h13" />{' '}
                            <path d="M8 19h13" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Bullets
                          </span>
                        </button>
                        <button
                          type="button"
                          className="tl"
                          aria-label="Numbers"
                          aria-pressed={v.numbersOn}
                          onMouseDown={v.hold}
                          onClick={v.numbers}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M11 5h10" /> <path d="M11 12h10" /> <path d="M11 19h10" /> <path d="M4 4h1v5" /> <path d="M4 9h2" />{' '}
                            <path d="M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Numbers
                          </span>
                        </button>
                        <button
                          type="button"
                          className="tl"
                          aria-label="Quote"
                          aria-pressed={v.quoteOn}
                          onMouseDown={v.hold}
                          onClick={v.quote}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M17 5H3" /> <path d="M21 12H8" /> <path d="M21 19H8" /> <path d="M3 12v7" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Quote
                          </span>
                        </button>
                        <i />
                        <button
                          type="button"
                          className="tl"
                          aria-label="Left"
                          aria-pressed={v.leftOn}
                          onMouseDown={v.hold}
                          onClick={v.left}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M21 5H3" /> <path d="M15 12H3" /> <path d="M17 19H3" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Left
                          </span>
                        </button>
                        <button
                          type="button"
                          className="tl"
                          aria-label="Center"
                          aria-pressed={v.centerOn}
                          onMouseDown={v.hold}
                          onClick={v.center}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M21 5H3" /> <path d="M17 12H7" /> <path d="M19 19H5" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Center
                          </span>
                        </button>
                        <button
                          type="button"
                          className="tl"
                          aria-label="Right"
                          aria-pressed={v.alrightOn}
                          onMouseDown={v.hold}
                          onClick={v.alright}
                        >
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M21 5H3" /> <path d="M21 12H9" /> <path d="M21 19H7" />
                          </svg>
                          <span className="tip" aria-hidden="true">
                            Right
                          </span>
                        </button>
                        <button type="button" className="tl word" aria-pressed={v.linkOn} onMouseDown={v.hold} onClick={v.link}>
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="m11 6 1.5-1.5a5 5 0 0 1 8.415 3.51A5 5 0 0 1 19.5 11.5L18 13" />{' '}
                            <path d="m13 18-1.5 1.5a5 5 0 0 1-8.415-3.51A5 5 0 0 1 4.5 12.5L6 11" /> <path d="m9 15 6-6" />
                          </svg>
                          <span>Link</span>
                        </button>
                      </div>

                      <div className="tools url" onKeyDown={v.urlKey}>
                        <svg
                          className="ic"
                          aria-hidden="true"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="m11 6 1.5-1.5a5 5 0 0 1 8.415 3.51A5 5 0 0 1 19.5 11.5L18 13" />{' '}
                          <path d="m13 18-1.5 1.5a5 5 0 0 1-8.415-3.51A5 5 0 0 1 4.5 12.5L6 11" /> <path d="m9 15 6-6" />
                        </svg>
                        <input type="url" ref={v.urlBox} placeholder="https://" aria-label="Link to add" autoComplete="off" />
                        <button type="button" className="plain" onClick={v.urlAdd}>
                          Add link
                        </button>
                        <button type="button" className="tl shut" aria-label="Close the link field" onMouseDown={v.hold} onClick={v.link}>
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M18 6 6 18" /> <path d="m6 6 12 12" />
                          </svg>
                        </button>
                      </div>
                    </div>

                    <div className="sw">
                      <div className="keys s0">
                        <button type="button" className="cap2 btn" onClick={v.mlNo}>
                          <span>Decline</span>
                        </button>
                        <button type="button" className="cap2 btn gold" onClick={v.mlSend}>
                          <svg
                            className="ic"
                            aria-hidden="true"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M22 12H6" />{' '}
                            <path d="M3.1 5.43a1 1 0 0 1 1.28-1.35l17 7a1 1 0 0 1 0 1.84l-17 7a1 1 0 0 1-1.28-1.35l2.5-5.28a3 3 0 0 0 0-2.58z" />
                          </svg>
                          <span>Send</span>
                        </button>
                        <button type="button" className="cap2 btn ink" onClick={v.mlSave}>
                          <span>Save to Gmail Drafts</span>
                        </button>
                      </div>

                      <div className="keys s1">
                        <span className="did" role="status">
                          <i>
                            <svg
                              className="ic"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.8"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                          </i>
                          Saved to Gmail Drafts
                        </span>
                        <button type="button" className="cap2 btn" aria-label="Undo, take the draft out of Gmail" onClick={v.mlBack}>
                          <span>Undo</span>
                        </button>
                      </div>

                      <div className="keys s2">
                        <span className="did" role="status">
                          <i>
                            <svg
                              className="ic"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.8"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                          </i>
                          Sent to Sam
                        </span>
                        <button type="button" className="cap2 btn" aria-label="Undo, stop the email" onClick={v.mlBack}>
                          <span>Undo</span>
                        </button>
                      </div>

                      <div className="keys s3">
                        <span className="did no" role="status">
                          <i>
                            <svg
                              className="ic"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.8"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M18 6 6 18" /> <path d="m6 6 12 12" />
                            </svg>
                          </i>
                          Declined
                        </span>
                        <button type="button" className="cap2 btn" aria-label="Undo, bring the draft back" onClick={v.mlBack}>
                          <span>Undo</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </section>
              </div>

              <div className="acts" role="group" aria-label="Actions for this answer" onClick={v.acted}>
                <button type="button" data-do="copy" aria-label="Copy">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />{' '}
                    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                  </svg>
                  <svg
                    className="ic ok"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                  <span className="tip" aria-hidden="true">
                    Copy
                  </span>
                </button>
                <button type="button" data-do="quote" aria-label="Reply" aria-pressed="false" data-say="Email to Sam, Project Sync">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M20 18v-2a4 4 0 0 0-4-4H4" /> <path d="m9 17-5-5 5-5" />
                  </svg>
                  <span className="tip" aria-hidden="true">
                    Reply
                  </span>
                </button>
                <button type="button" data-do="up" aria-label="Good answer" aria-pressed="false">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88" />{' '}
                    <path d="M7 10v12" />
                  </svg>
                  <span className="tip" aria-hidden="true">
                    Good answer
                  </span>
                </button>
                <button type="button" data-do="down" aria-label="Bad answer" aria-pressed="false">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88" />{' '}
                    <path d="M17 14V2" />
                  </svg>
                  <span className="tip" aria-hidden="true">
                    Bad answer
                  </span>
                </button>
                <button type="button" data-do="again" aria-label="Try again">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /> <path d="M3 3v5h5" />
                  </svg>
                  <span className="tip" aria-hidden="true">
                    Try again
                  </span>
                </button>
                <button type="button" data-do="trash" aria-label="Delete">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M10 11v6" /> <path d="M14 11v6" /> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /> <path d="M3 6h18" />{' '}
                    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                  </svg>
                  <span className="tip" aria-hidden="true">
                    Delete
                  </span>
                </button>
              </div>
            </div>
          </section>

          <footer className="dock">
            <div className="flash" role="status">
              <span>Deleted</span>
              <button type="button" onClick={v.acted} data-do="undo">
                Undo
              </button>
            </div>

            <button type="button" className="cap2 latest gone" onClick={v.jump}>
              Jump to latest
              <svg
                className="ic"
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 5v14" /> <path d="m19 12-7 7-7-7" />
              </svg>
            </button>

            <div className="field box">
              <div className="with quote" hidden>
                <span className="tile" aria-hidden="true">
                  <svg
                    className="i"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
                    <path className="a" d="m9 17-5-5 5-5" />
                  </svg>
                </span>
                <div className="tx">
                  <b>Replying to One</b>
                  <span />
                </div>
                <button type="button" className="off" data-do="unquote" aria-label="Cancel the reply" onClick={v.acted}>
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M18 6 6 18" /> <path d="m6 6 12 12" />
                  </svg>
                </button>
              </div>

              <div className="in" onKeyDown={v.key} onInput={v.grow}>
                <textarea rows="1" placeholder="Message One" aria-label="Message One" autoComplete="off" onInput={v.type} />
                <div className="ear" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                  <i />
                  <i />
                  <span>Listening</span>
                </div>
                <a className="cap2 nib" href={to('Chat04Attach')} aria-label="Add a file">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M5 12h14" /> <path d="M12 5v14" />
                  </svg>
                  <span className="tip" aria-hidden="true">
                    Add a file
                  </span>
                </a>
                <a className="cap2 nib ink send" href={to('Chat13Thinking')} aria-label="Send">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M12 19.5V5M5.5 11.2L12 4.7l6.5 6.5" />
                  </svg>
                  <span className="tip" aria-hidden="true">
                    Send
                  </span>
                </a>
              </div>
            </div>

            <div className="bar">
              <span className="sr" role="status" />

              <span className="glass" aria-hidden="true">
                <i className="grain" />
                <i className="ray" />
                <i className="ring" />
                <i className="ring" />
              </span>

              <button type="button" className="disc" data-voice="" aria-label="Talk to One" onClick={v.talk}>
                <svg
                  className="ic wv"
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M4 10v4M8 7v10M12 4.5v15M16 7.5v9M20 10v4" />
                </svg>
                <svg
                  className="ic quit"
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor" />
                </svg>
                <span className="tip" aria-hidden="true">
                  Talk to One
                </span>
              </button>

              <nav className="tabs" aria-label="Main" onClick={v.glide}>
                <span className="drop" aria-hidden="true" />

                <a className="tab sel" href={to('Chat12Actions')} aria-current="page">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M20.5 11.6a8 8 0 0 1-11.7 7.1L4 20l1.4-4.4a8 8 0 1 1 15.1-4z" />
                  </svg>
                  <span>One</span>
                </a>

                <a className="tab" href="#dashboard">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect width="7" height="7" x="3" y="3" rx="1" /> <rect width="7" height="7" x="14" y="3" rx="1" />{' '}
                    <rect width="7" height="7" x="14" y="14" rx="1" /> <rect width="7" height="7" x="3" y="14" rx="1" />
                  </svg>
                  <span>Dashboard</span>
                </a>

                <a className="tab" href="#connect">
                  <svg
                    className="ic"
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <circle cx="12" cy="12" r="8.6" />
                    <path d="M15.4 8.6l-2 4.8-4.8 2 2-4.8z" />
                  </svg>
                  <span>Connect</span>
                </a>

                <a className="tab" href="#feed" aria-label="Feed, something new">
                  <span className="new">
                    <svg
                      className="ic"
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M15 18h-5" /> <path d="M18 14h-8" />{' '}
                      <path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-4 0v-9a2 2 0 0 1 2-2h2" />{' '}
                      <rect width="8" height="4" x="10" y="6" rx="1" />
                    </svg>
                  </span>
                  <span>Feed</span>
                </a>
              </nav>
            </div>
          </footer>
        </main>
      </div>
    );
  }
}
