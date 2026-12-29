// Canvas board: "Chat 07, desktop: What One has done" (Chat07ActivityDesktop). Drawn at 1440 x 900.
import Logic from './logic.desktop';
import { to } from '../../../nav';
import OneSign from '../../../art/OneSign';
import OneSignSheet from '../../../art/OneSignSheet';
import '../../../styles/chat-02-04-05-06-07-08-09-10-desktop.css';

export default class Chat07ActivityDesktop extends Logic {
  render() {
    const v = this.renderVals();
    return (
      <div className="one-ui chat-02-04-05-06-07-08-09-10-desktop">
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

          <header inert className="top">
            <a tabIndex="-1" className="cap2 nib l" href={to('Chat02History')} aria-label="Your chats">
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
              <a tabIndex="-1" className="name" href={to('Chat07Activity')} aria-label="One. See what it has done">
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

              <a tabIndex="-1" className="run" href={to('Chat03Model')} aria-label="One is ready. Model: Gemini Helium. Change it">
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

            <a tabIndex="-1" className="cap2 nib r" href="#account" aria-label="Your account, Aarav">
              <span>A</span>
              <span className="tip u e" aria-hidden="true">
                Your account
              </span>
            </a>
          </header>

          <section inert className="thread end" aria-label="Conversation" onClick={v.tap}>
            <div className="col">
              <p className="you">It should be a PDF, not a doc.</p>

              <div className="says">
                <p>Google Drive gave me no PDF. You can get it:</p>

                <ol>
                  <li>
                    {'Open '}
                    <a tabIndex="-1" href="#doc">
                      trip plan
                    </a>
                    {' in Google Docs.'}
                  </li>
                  <li>
                    {'Choose '}
                    <b>File, Download, PDF</b>.
                  </li>
                  <li>Add the PDF to your Trips folder.</li>
                </ol>
              </div>

              <p className="day" style={{ margin: '58px 0 40px' }}>
                Today, 9:41 AM
              </p>

              <p className="you">Read my upcoming events</p>

              <div className="says">
                <p>
                  {'You have 2 events: '}
                  <b>Design Sync</b>, today and next Tuesday, both at 11:30 AM.
                </p>
              </div>

              <p className="you">Add Project Review at 1 PM</p>
              <div className="acts youacts" role="group" aria-label="Actions for your message" onClick={v.acted}>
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
                <button type="button" data-do="quote" aria-label="Reply" aria-pressed="false">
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
              </div>

              <div className="says">
                <p className="sw">
                  <span className="s0">
                    <b>Project Review</b>
                    {' is ready for today, 1 to 2 PM. Press '}
                    <b>Add to Calendar</b>
                    {' to save it.'}
                  </span>
                  <span className="s1">
                    <b>Project Review</b>
                    {' is in your calendar for today, 1 to 2 PM.'}
                  </span>
                  <span className="s2">
                    {'I did not add '}
                    <b>Project Review</b>. Your calendar is as it was.
                  </span>
                </p>

                <section className="panel card evs" aria-label="Event to check: Project Review" onClick={v.acted}>
                  <div className="top1">
                    <span className="leaf" aria-hidden="true">
                      <span>Tue</span>
                      <b>15</b>
                    </span>
                    <div className="tx">
                      <b className="big">Project Review</b>
                      <span className="dim">Today, 1:00 to 2:00 PM</span>
                    </div>
                  </div>

                  <div className="sw">
                    <div className="keys s0">
                      <button type="button" className="cap2 btn" data-do="ev2">
                        <span>Not now</span>
                      </button>
                      <button type="button" className="cap2 btn ink" data-do="ev1">
                        <span>Add to Calendar</span>
                      </button>
                    </div>

                    <div className="keys s1">
                      <button type="button" className="cap2 btn" data-do="ev0" aria-label="Undo, take the event out of your calendar">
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
                      <button type="button" className="cap2 btn" data-do="ev0" aria-label="Undo, bring the event back">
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
                  <span className="tip" aria-hidden="true">
                    Copy
                  </span>
                </button>
                <button type="button" data-do="quote" aria-label="Reply" aria-pressed="false">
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

          <footer inert className="dock">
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
                <a tabIndex="-1" className="cap2 nib" href={to('Chat04Attach')} aria-label="Add a file">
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
                <a tabIndex="-1" className="cap2 nib ink send" href={to('Chat13Thinking')} aria-label="Send">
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

                <a tabIndex="-1" className="tab sel" href={to('Chat12Actions')} aria-current="page">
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

                <a tabIndex="-1" className="tab" href="#dashboard">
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

                <a tabIndex="-1" className="tab" href="#connect">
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

                <a tabIndex="-1" className="tab" href="#feed" aria-label="Feed, something new">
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

          <a className="veil" href={to('Chat12Actions')} tabIndex="-1" aria-label="Close" />

          <section
            tabIndex="-1"
            ref={v.opened}
            onKeyDown={v.esc}
            onClick={v.left}
            className="over right"
            role="dialog"
            aria-modal="true"
            aria-labelledby="t"
          >
            <div className="ptop">
              <div className="who">
                <h2 className="me" id="t">
                  <span className="name" aria-label="One">
                    <i aria-hidden="true">
                      <svg viewBox="186 139 646 694" fill="none">
                        <OneSignSheet />
                      </svg>
                    </i>
                    <span className="draft" aria-hidden="true">
                      ne
                    </span>
                  </span>
                </h2>

                <div className="run">
                  <span className="led" aria-hidden="true" />
                  <span>Online</span>
                  <span className="gap" aria-hidden="true" />
                  <a className="ren" href={to('Chat10Rename')}>
                    <b>Rename</b>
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
                      <path d="M13 21h8" /> <path d="m15 5 4 4" />{' '}
                      <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
                    </svg>
                  </a>
                </div>
              </div>

              <a className="cap2 nib r" ref={v.shut} href={to('Chat12Actions')} aria-label="Close">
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
                <span className="tip u e" aria-hidden="true">
                  Close
                </span>
              </a>

              <nav className="cap2 segs tri" aria-label="Activity, tasks and approvals">
                <a className="sel" href={to('Chat07Activity')} aria-current="page">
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
                    <path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" />
                  </svg>
                  <span>Activity</span>
                </a>
                <a href={to('Chat08Tasks')}>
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
                    <path d="M13 5h8" /> <path d="M13 12h8" /> <path d="M13 19h8" /> <path d="m3 17 2 2 4-4" /> <path d="m3 7 2 2 4-4" />
                  </svg>
                  <span>Tasks</span>
                </a>
                <a href={to('Chat09Approvals')}>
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
                    <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />{' '}
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                  <span>Approvals</span>
                </a>
              </nav>
            </div>

            <div className="pbody">
              <div className="pcol">
                <div className="first">
                  <div>
                    <h3>
                      {'What '}
                      <span className="agent">One</span>
                      {' did'}
                    </h3>
                    <p>Earlier today</p>
                  </div>
                </div>

                <div className="log" style={{ '--in': 'calc(var(--tile) + 12px - var(--ti)*2)' }}>
                  <div className="fold">
                    <button type="button" aria-expanded={v.f0On} onClick={v.f0}>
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
                      </span>
                      <span className="tx">
                        <b>Prepared an event for you to confirm</b>
                        <span className="src">
                          <span>Google Calendar</span>
                          <span className="gap" aria-hidden="true" />
                          <span>9:45 AM</span>
                        </span>
                      </span>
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
                    </button>
                    {v.f0On ? (
                      <div className="in">
                        <ul>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Today, 1 to 2 PM</span>
                          </li>
                          <li>
                            <svg
                              className="ic"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <circle cx="12" cy="12" r="10" /> <path d="M12 6v6l4 2" />
                            </svg>
                            <span>Not in your calendar yet</span>
                          </li>
                        </ul>
                        <a className="plain" href={to('Chat12Actions')}>
                          Go to the event
                        </a>
                      </div>
                    ) : null}
                  </div>

                  <div className="fold">
                    <button type="button" aria-expanded={v.f1On} onClick={v.f1}>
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
                      </span>
                      <span className="tx">
                        <b>Checked that 1 PM is free</b>
                        <span className="src">
                          <span>Google Calendar</span>
                          <span className="gap" aria-hidden="true" />
                          <span>9:44 AM</span>
                        </span>
                      </span>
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
                    </button>
                    {v.f1On ? (
                      <div className="in">
                        <ul>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Nothing else from 1 to 2 PM</span>
                          </li>
                        </ul>
                      </div>
                    ) : null}
                  </div>

                  <div className="fold">
                    <button type="button" aria-expanded={v.f2On} onClick={v.f2}>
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
                      </span>
                      <span className="tx">
                        <b>Read your next events</b>
                        <span className="src">
                          <span>Google Calendar</span>
                          <span className="gap" aria-hidden="true" />
                          <span>9:41 AM</span>
                        </span>
                      </span>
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
                    </button>
                    {v.f2On ? (
                      <div className="in">
                        <ul>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Found 2, both Design Sync</span>
                          </li>
                        </ul>
                      </div>
                    ) : null}
                  </div>

                  <div className="fold">
                    <button type="button" aria-expanded={v.f3On} onClick={v.f3}>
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
                          <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                          <path className="a" d="m9.5 10.5 5 5" />
                          <path className="a" d="m14.5 10.5-5 5" />
                        </svg>
                      </span>
                      <span className="tx">
                        <b>Could not save a PDF</b>
                        <span className="src">
                          <span>Google Drive</span>
                          <span className="gap" aria-hidden="true" />
                          <span>2 steps</span>
                          <span className="gap" aria-hidden="true" />
                          <span>9:34 AM</span>
                        </span>
                      </span>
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
                    </button>
                    {v.f3On ? (
                      <div className="in">
                        <ul>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Found the trip plan</span>
                          </li>
                          <li>
                            <svg
                              className="ic bad"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M18 6 6 18" /> <path d="m6 6 12 12" />
                            </svg>
                            <span>Google Drive gave no PDF</span>
                          </li>
                        </ul>
                        <a className="plain" href={to('Chat01Thread')}>
                          How to get the PDF yourself
                        </a>
                      </div>
                    ) : null}
                  </div>

                  <div className="fold">
                    <button type="button" aria-expanded={v.f4On} onClick={v.f4}>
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
                          <path
                            className="a"
                            d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
                          />
                        </svg>
                      </span>
                      <span className="tx">
                        <b>Put the trip plan in a folder</b>
                        <span className="src">
                          <span>Google Drive</span>
                          <span className="gap" aria-hidden="true" />
                          <span>2 steps</span>
                          <span className="gap" aria-hidden="true" />
                          <span>9:31 AM</span>
                        </span>
                      </span>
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
                    </button>
                    {v.f4On ? (
                      <div className="in">
                        <ul>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Made the folder Trips</span>
                          </li>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Moved the trip plan into it</span>
                          </li>
                        </ul>
                      </div>
                    ) : null}
                  </div>

                  <div className="fold">
                    <button type="button" aria-expanded={v.f5On} onClick={v.f5}>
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
                          <path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
                          <path d="M14 2v5a1 1 0 0 0 1 1h5" />
                          <path className="a" d="M10 9H8" />
                          <path className="a" d="M16 13H8" />
                          <path className="a" d="M16 17H8" />
                        </svg>
                      </span>
                      <span className="tx">
                        <b>Wrote the trip plan</b>
                        <span className="src">
                          <span>Google Docs</span>
                          <span className="gap" aria-hidden="true" />
                          <span>9:30 AM</span>
                        </span>
                      </span>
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
                    </button>
                    {v.f5On ? (
                      <div className="in">
                        <ul>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>A new document, 1 page</span>
                          </li>
                        </ul>
                      </div>
                    ) : null}
                  </div>

                  <div className="fold">
                    <button type="button" aria-expanded={v.f6On} onClick={v.f6}>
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
                          <path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719" />
                          <path className="a" d="M8 12h.01" />
                          <path className="a" d="M12 12h.01" />
                          <path className="a" d="M16 12h.01" />
                        </svg>
                      </span>
                      <span className="tx">
                        <b>Asked you for a name</b>
                        <span className="src">
                          <span>This chat</span>
                          <span className="gap" aria-hidden="true" />
                          <span>9:28 AM</span>
                        </span>
                      </span>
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
                    </button>
                    {v.f6On ? (
                      <div className="in">
                        <ul>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>You chose trip plan</span>
                          </li>
                        </ul>
                      </div>
                    ) : null}
                  </div>

                  <div className="fold">
                    <button type="button" aria-expanded={v.f7On} onClick={v.f7}>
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
                          <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
                          <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
                          <path className="a" d="m9 14 2 2 4-4" />
                        </svg>
                      </span>
                      <span className="tx">
                        <b>Planned the work</b>
                        <span className="src">
                          <span>This chat</span>
                          <span className="gap" aria-hidden="true" />
                          <span>4 steps</span>
                          <span className="gap" aria-hidden="true" />
                          <span>9:27 AM</span>
                        </span>
                      </span>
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
                    </button>
                    {v.f7On ? (
                      <div className="in">
                        <ul>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Read your message</span>
                          </li>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Looked for older versions</span>
                          </li>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Chose Google Drive</span>
                          </li>
                          <li>
                            <svg
                              className="ic good"
                              aria-hidden="true"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M20 6 9 17l-5-5" />
                            </svg>
                            <span>Asked for a name</span>
                          </li>
                        </ul>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          </section>
        </main>
      </div>
    );
  }
}
