// Canvas board: "Chat 17, phone: Calendar event" (Chat17CalendarPhone). Drawn at 390 x 844.
import Logic from './logic.phone';
import { to } from '../../../nav';
import OneSign from '../../../art/OneSign';
import '../../../styles/chat-17-18-phone.css';

export default class Chat17CalendarPhone extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui chat-17-18-phone">
        <main className={`app ${v.mood ?? ''}`} ref={v.here} onClick={v.leave} style={{ width: '390px', height: '844px' }}>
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
                  'radial-gradient(112% 68% at 0% -6%, rgba(243, 233, 216, 0.300) 0%, rgba(243, 233, 216, 0.289) 8%, rgba(243, 233, 216, 0.261) 18%, rgba(243, 233, 216, 0.219) 29%, rgba(243, 233, 216, 0.168) 41%, rgba(243, 233, 216, 0.115) 53%, rgba(243, 233, 216, 0.069) 65%, rgba(243, 233, 216, 0.035) 77%, rgba(243, 233, 216, 0.011) 89%, rgba(243, 233, 216, 0.000) 100%)',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(112% 68% at 100% -6%, rgba(241, 236, 227, 0.300) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0.000) 100%)',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(66% 31% at 50% 34.5%, rgba(251, 235, 208, 0.210) 0%, rgba(251, 235, 208, 0.202) 8%, rgba(251, 235, 208, 0.183) 18%, rgba(251, 235, 208, 0.153) 29%, rgba(251, 235, 208, 0.118) 41%, rgba(251, 235, 208, 0.080) 53%, rgba(251, 235, 208, 0.048) 65%, rgba(251, 235, 208, 0.025) 77%, rgba(251, 235, 208, 0.008) 89%, rgba(251, 235, 208, 0.000) 100%)',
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
            </a>
          </header>

          <section className="thread end" aria-label="Conversation" onClick={v.tap}>
            <div className="col">
              <p className="day">Today, 10:05 AM</p>

              <p className="you older">
                Prepare an event for tomorrow, 4:00 to 4:30 PM, called Audit Review. Do not add it yet.
                <button type="button" className="more" aria-expanded="false">
                  Actions for this message
                </button>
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
                  </button>
                  <button type="button" data-do="quote" aria-label="Reply" aria-pressed="false" data-say="Prepare an event for tomorrow">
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
                      <span>Used 2 tools, 5.1 s</span>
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
                          <circle cx="12" cy="12" r="10" />
                          <path className="a" d="M12 6v6l4 2" />
                        </svg>
                        <b>Date and time</b>
                        <span>{'tomorrow is Wednesday, Dec 16'}</span>
                      </p>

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
                        <b>Google Calendar</b>
                        <span>looked for clashes, none found</span>
                      </p>
                    </div>
                  ) : null}
                </li>
              </ol>

              <div className="says">
                <p className="sw">
                  <span className="s0">
                    <span className="ph">
                      <b>Audit Review</b>
                      {' is ready for tomorrow, Dec 16: 30 minutes, no clashes. Nothing has been added yet. Tap '}
                      <b>Add to Calendar</b>
                      {' to save it.'}
                    </span>
                  </span>
                  <span className="s1">
                    <span className="ph">
                      <b>Audit Review</b>
                      {' is in your calendar for tomorrow, Dec 16, 4:00 to 4:30 PM.'}
                    </span>{' '}
                    <span className="ph">You can still undo it.</span>
                  </span>
                  <span className="s2">
                    <span className="ph">
                      {'I did not add '}
                      <b>Audit Review</b>.
                    </span>{' '}
                    <span className="ph">Your calendar is as it was.</span> <span className="ph">Undo brings the event back.</span>
                  </span>
                </p>

                <section className={`panel card ev ${v.ev ?? ''}`} ref={v.card} aria-label="Event to check: Audit Review">
                  <div className="top1">
                    <span className="leaf" aria-hidden="true">
                      <span>Wed</span>
                      <b>16</b>
                    </span>

                    <div className="tx">
                      <div className="ln">
                        <b className="big">Audit Review</b>
                        <span className="pill soft st">Ready to schedule</span>
                      </div>
                      <span className="when">
                        {'Tomorrow, 4:00 to 4:30 PM'}
                        <span className="sr">, Wednesday, December 16, 30 minutes</span>
                      </span>
                    </div>
                  </div>

                  <div className="lane" aria-hidden="true">
                    <div className="way">
                      <i style={{ left: '8.33%' }} />
                      <i style={{ left: '91.67%' }} />
                      <i className="on" style={{ left: '36.11%' }} />
                      <i className="on" style={{ left: '63.89%' }} />
                      <span className="blk" style={{ left: '36.11%', right: '36.11%' }}>
                        <span className="sw">
                          <span className="s0">30 minutes</span>
                          <span className="s1">
                            <svg
                              className="ic"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.6"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                          </span>
                          <span className="s2">30 minutes</span>
                        </span>
                      </span>
                    </div>

                    <span style={{ left: '8.33%' }}>3:30</span>
                    <span style={{ left: '91.67%' }}>5:00</span>
                    <b style={{ left: '36.11%' }}>4:00</b>
                    <b style={{ left: '63.89%' }}>4:30</b>
                  </div>

                  <ul className="facts">
                    <li>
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
                      <span className="fx">
                        <b>Google Calendar</b>
                        {' aarav@example.com'}
                      </span>
                    </li>

                    <li>
                      <svg
                        className="i"
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path className="a" d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5" />
                        <rect x="2" y="6" width="14" height="12" rx="2" />
                      </svg>
                      <span className="fx">
                        <b>A Google Meet link</b>{' '}
                        <span className="sw">
                          <span className="s0">will be in the event</span>
                          <span className="s1">is in the event</span>
                          <span className="s2">was not made</span>
                        </span>
                      </span>
                    </li>

                    <li>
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
                      <span className="fx">
                        <b>No guests</b>
                        {' to notify'}
                      </span>
                    </li>
                  </ul>

                  <div className="sw">
                    <div className="keys s0">
                      <button type="button" className="cap2 btn" onClick={v.evNo}>
                        <span>Not now</span>
                      </button>
                      <button type="button" className="cap2 btn ink" onClick={v.evAdd}>
                        <span>Add to Calendar</span>
                      </button>
                    </div>

                    <div className="keys s1">
                      <button type="button" className="cap2 btn" aria-label="Undo, take the event out of your calendar" onClick={v.evBack}>
                        <span>Undo</span>
                      </button>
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
                        Added to your calendar
                      </span>
                    </div>

                    <div className="keys s2">
                      <button type="button" className="cap2 btn" aria-label="Undo, bring the event back" onClick={v.evBack}>
                        <span>Undo</span>
                      </button>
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
                        Not added
                      </span>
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
                </button>
                <button type="button" data-do="quote" aria-label="Reply" aria-pressed="false" data-say="Audit Review, tomorrow at 4 PM">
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
                </a>
                <button type="button" className="cap2 nib ink halt2" aria-label="Stop One">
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
                    <rect x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor" />
                  </svg>
                </button>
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

              <button type="button" className="disc halt" aria-label="Stop One">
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
                  <rect x="6.5" y="6.5" width="11" height="11" rx="2.2" fill="currentColor" />
                </svg>
              </button>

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

          <div className="kbd" aria-hidden="true">
            <div>
              <button type="button" tabIndex="-1" data-k="q">
                q
              </button>
              <button type="button" tabIndex="-1" data-k="w">
                w
              </button>
              <button type="button" tabIndex="-1" data-k="e">
                e
              </button>
              <button type="button" tabIndex="-1" data-k="r">
                r
              </button>
              <button type="button" tabIndex="-1" data-k="t">
                t
              </button>
              <button type="button" tabIndex="-1" data-k="y">
                y
              </button>
              <button type="button" tabIndex="-1" data-k="u">
                u
              </button>
              <button type="button" tabIndex="-1" data-k="i">
                i
              </button>
              <button type="button" tabIndex="-1" data-k="o">
                o
              </button>
              <button type="button" tabIndex="-1" data-k="p">
                p
              </button>
            </div>

            <div>
              <button type="button" tabIndex="-1" data-k="a">
                a
              </button>
              <button type="button" tabIndex="-1" data-k="s">
                s
              </button>
              <button type="button" tabIndex="-1" data-k="d">
                d
              </button>
              <button type="button" tabIndex="-1" data-k="f">
                f
              </button>
              <button type="button" tabIndex="-1" data-k="g">
                g
              </button>
              <button type="button" tabIndex="-1" data-k="h">
                h
              </button>
              <button type="button" tabIndex="-1" data-k="j">
                j
              </button>
              <button type="button" tabIndex="-1" data-k="k">
                k
              </button>
              <button type="button" tabIndex="-1" data-k="l">
                l
              </button>
            </div>

            <div>
              <button type="button" tabIndex="-1" data-k="shift" className="sp">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 4.5l7 7.5h-3.8v6.5H8.8V12H5z" />
                </svg>
              </button>
              <button type="button" tabIndex="-1" data-k="z">
                z
              </button>
              <button type="button" tabIndex="-1" data-k="x">
                x
              </button>
              <button type="button" tabIndex="-1" data-k="c">
                c
              </button>
              <button type="button" tabIndex="-1" data-k="v">
                v
              </button>
              <button type="button" tabIndex="-1" data-k="b">
                b
              </button>
              <button type="button" tabIndex="-1" data-k="n">
                n
              </button>
              <button type="button" tabIndex="-1" data-k="m">
                m
              </button>
              <button type="button" tabIndex="-1" data-k="back" className="sp">
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M9 5.5h9.5a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5H9L3.5 12zM11.5 9.5l5 5M16.5 9.5l-5 5" />
                </svg>
              </button>
            </div>

            <div>
              <button type="button" tabIndex="-1" data-k="123" className="sp n">
                123
              </button>
              <button type="button" tabIndex="-1" data-k="space" className="wide">
                space
              </button>
              <button type="button" tabIndex="-1" data-k="enter" className="sp n">
                return
              </button>
            </div>
          </div>

          <div className="flights" aria-hidden="true" />
        </main>
      </div>
    );
  }
}
