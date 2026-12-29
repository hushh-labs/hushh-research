// Canvas board: "1 Login, desktop" (Flow1LoginGoldDesktop). Drawn at 1440 x 900.
import Logic from './logic';
import { to } from '../../../nav';
import OneSign from '../../../art/OneSign';
import './desktop.css';

export default class Flow1LoginDesktop extends Logic {
  render() {
    const {
      busy,
      microsoftOffered,
      termsHref,
      privacyHref,
      signInDestination,
      notice,
      recoveryMessage,
      recoveryProvider,
      attentionRequired,
      initialContacts,
      browserHandoff,
      ssoSlot,
      emailSlot,
      emailExpanded,
      reviewerSlot,
    } = this.renderVals();
    const showDefaultProviders = !emailExpanded && !browserHandoff && !recoveryProvider;
    const showGoogle = showDefaultProviders || (!emailExpanded && !browserHandoff && recoveryProvider === 'google');
    const showMicrosoft = microsoftOffered && (showDefaultProviders || (!emailExpanded && !browserHandoff && recoveryProvider === 'microsoft'));
    const showApple = showDefaultProviders || (!emailExpanded && !browserHandoff && recoveryProvider === 'apple');
    const showInlineExtras = Boolean(notice || recoveryMessage || attentionRequired || initialContacts || browserHandoff || ssoSlot || emailSlot || reviewerSlot || recoveryProvider);
    return (
      <div className="one-ui flow1-login-desktop">
        <main
          data-testid="auth-step-primary"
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
            overflow: showInlineExtras ? 'visible' : 'hidden',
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
              overflow: 'hidden',
              background: 'linear-gradient(180deg, #fbf7f1 0%, #faf6f0 45%, #fcf8f2 100%)',
            }}
          >
            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 10% -6%, rgba(243, 233, 216, 0.3) 0%, rgba(243, 233, 216, 0.289) 8%, rgba(243, 233, 216, 0.261) 18%, rgba(243, 233, 216, 0.219) 29%, rgba(243, 233, 216, 0.168) 41%, rgba(243, 233, 216, 0.115) 53%, rgba(243, 233, 216, 0.069) 65%, rgba(243, 233, 216, 0.035) 77%, rgba(243, 233, 216, 0.011) 89%, rgba(243, 233, 216, 0) 100%)',
                animation: 'breathe--flow1-login-desktop 8s ease-in-out 0s infinite alternate',
              }}
            />

            <div
              style={{
                position: 'absolute',
                inset: '0',
                background:
                  'radial-gradient(70% 78% at 90% -6%, rgba(241, 236, 227, 0.3) 0%, rgba(241, 236, 227, 0.289) 8%, rgba(241, 236, 227, 0.261) 18%, rgba(241, 236, 227, 0.219) 29%, rgba(241, 236, 227, 0.168) 41%, rgba(241, 236, 227, 0.115) 53%, rgba(241, 236, 227, 0.069) 65%, rgba(241, 236, 227, 0.035) 77%, rgba(241, 236, 227, 0.011) 89%, rgba(241, 236, 227, 0) 100%)',
                animation: 'breathe--flow1-login-desktop 10s ease-in-out 2.4s infinite alternate',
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
            href={to('Intro')}
            role="button"
            aria-label={busy ? 'Sign-in in progress' : 'Go back'}
            aria-disabled={busy || undefined}
            data-voice-control-id={busy ? undefined : 'auth_back'}
            onClick={this.handleBack}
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

          <div
            className="frame"
            style={{
              position: 'relative',
              zIndex: '3',
              width: '100%',
              minHeight: '600px',
              height: showInlineExtras ? 'auto' : '600px',
              paddingBlock: showInlineExtras ? '36px' : undefined,
              flex: 'none',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
            }}
          >
            <div style={{ width: '100%', height: '224px', padding: '0px 24px 0', flex: 'none' }}>
              <h1
                aria-label="Welcome to One"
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
                    <span className="draft">ne</span>
                  </span>
                </span>
              </h1>

              <div data-sub="" data-auth-supporting-content="" style={{ padding: '14px 0 0', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                <p className="s" style={{ margin: '0', maxWidth: '480px', textWrap: 'balance' }}>
                  By continuing you agree to our
                  <br />
                  <a className="plain" href={termsHref} data-voice-control-id="auth_terms" onClick={this.handleTerms}>
                    Terms
                  </a>
                  {' and '}
                  <a className="plain" href={privacyHref} data-voice-control-id="auth_privacy" onClick={this.handlePrivacy}>
                    Privacy Policy
                  </a>
                  .
                </p>
                {signInDestination ? (
                  <p data-testid="auth-sign-in-destination" className="s" style={{ margin: '8px 0 0', maxWidth: '480px', fontSize: '18px', lineHeight: '24px' }}>
                    Sign in to open {signInDestination}.
                  </p>
                ) : null}
              </div>
            </div>

            <div
              data-form=""
              data-auth-content-block=""
              style={{
                position: 'relative',
                zIndex: '5',
                width: '100%',
                minHeight: '304px',
                height: showInlineExtras ? 'auto' : '304px',
                paddingBottom: showInlineExtras ? '14px' : undefined,
                flex: 'none',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
              }}
            >
              <div className="form full">
                {showInlineExtras ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', width: '100%' }}>
                    {notice ? <div data-one-ui-host-slot="">{notice}</div> : null}
                    {initialContacts ? <div data-one-ui-host-slot="">{initialContacts}</div> : null}
                    {!emailExpanded && recoveryMessage ? (
                      <p
                        role="status"
                        data-testid="auth-provider-recovery"
                        style={{ margin: '0', fontSize: '18px', lineHeight: '24px', color: '#5b554d', textAlign: 'center' }}
                      >
                        {recoveryMessage}
                      </p>
                    ) : null}
                    {!emailExpanded && attentionRequired ? (
                      <p
                        role="status"
                        style={{
                          margin: '0',
                          padding: '12px 16px',
                          borderRadius: '12px',
                          background: '#e3be79',
                          color: '#1d1d1f',
                          fontSize: '18px',
                          lineHeight: '24px',
                          textAlign: 'center',
                        }}
                      >
                        The provider window needs attention. You can retry the same sign-in option securely.
                      </p>
                    ) : null}
                    {!emailExpanded && browserHandoff ? <div data-one-ui-host-slot="">{browserHandoff}</div> : null}
                    {!emailExpanded && ssoSlot ? <div data-one-ui-host-slot="">{ssoSlot}</div> : null}
                    {emailSlot ? <div data-one-ui-host-slot="">{emailSlot}</div> : null}
                    {!emailExpanded && reviewerSlot ? <div data-one-ui-host-slot="">{reviewerSlot}</div> : null}
                  </div>
                ) : null}
                {showGoogle || showMicrosoft || (!emailExpanded && recoveryProvider) ? (
                  <div className="foot two-ways" data-auth-provider-actions="">
                    {showGoogle ? (
                      <button
                        type="button"
                        className={`cta rose${busy ? ' wait' : ''}`}
                        disabled={busy}
                        data-voice-control-id="auth_google"
                        onClick={this.handleGoogle}
                      >
                        <span className="side" aria-hidden="true" />
                        <span className="face">
                          <span className="disc">
                            <svg aria-hidden="true" viewBox="0 0 24 24" className="brand">
                              <path
                                fill="#4285F4"
                                d="M22.6 12.2c0-.8-.1-1.5-.2-2.2H12v4.3h5.9a5.1 5.1 0 0 1-2.2 3.3v2.8h3.6c2.1-1.9 3.3-4.8 3.3-8.2z"
                              />
                              <path fill="#34A853" d="M12 23c3 0 5.5-1 7.3-2.6l-3.6-2.8a6.7 6.7 0 0 1-9.9-3.5H2.1v2.9A11 11 0 0 0 12 23z" />
                              <path fill="#FBBC05" d="M5.8 14.1a6.6 6.6 0 0 1 0-4.2V7H2.1a11 11 0 0 0 0 10z" />
                              <path fill="#EA4335" d="M12 5.4c1.6 0 3.1.6 4.2 1.6l3.2-3.1A11 11 0 0 0 2.1 7l3.7 2.9A6.6 6.6 0 0 1 12 5.4z" />
                            </svg>
                          </span>
                          <span>Continue with Google</span>
                        </span>
                      </button>
                    ) : null}

                    {showMicrosoft ? (
                      <button
                        type="button"
                        className={`cta rose${busy ? ' wait' : ''}`}
                        disabled={busy}
                        data-voice-control-id="auth_microsoft"
                        onClick={this.handleMicrosoft}
                      >
                        <span className="side" aria-hidden="true" />
                        <span className="face">
                          <span className="disc">
                            <svg aria-hidden="true" viewBox="0 0 24 24" className="brand">
                              <path fill="#F25022" d="M3 3h8.5v8.5H3z" />
                              <path fill="#7FBA00" d="M12.5 3H21v8.5h-8.5z" />
                              <path fill="#00A4EF" d="M3 12.5h8.5V21H3z" />
                              <path fill="#FFB900" d="M12.5 12.5H21V21h-8.5z" />
                            </svg>
                          </span>
                          <span>Continue with Microsoft</span>
                        </span>
                      </button>
                    ) : null}

                    {!emailExpanded && recoveryProvider && recoveryProvider !== 'apple' ? (
                      <button
                        type="button"
                        className="plain"
                        disabled={busy}
                        onClick={this.handleClearRecovery}
                        style={{ background: 'none', border: 0, padding: '8px 0 0', font: 'inherit', fontSize: '18px', cursor: 'pointer' }}
                      >
                        Use another sign-in method
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            {showApple ? (
              <div style={{ position: 'relative', zIndex: '4', width: '480px', maxWidth: 'calc(100% - 48px)', margin: '0', flex: 'none' }}>
                <button
                  type="button"
                  className={`cta go${busy ? ' wait' : ''}`}
                  disabled={busy}
                  data-voice-control-id="auth_apple"
                  onClick={this.handleApple}
                >
                  <span className="side" aria-hidden="true" />
                  <span className="face">
                    <svg aria-hidden="true" viewBox="0 0 24 24" className="brand">
                      <path
                        fill="#fff8ee"
                        d="M16.6 12.7c0-2.4 2-3.6 2.1-3.7-1.1-1.7-2.9-1.9-3.5-1.9-1.5-.2-2.9.9-3.7.9-.7 0-1.9-.9-3.2-.8-1.6 0-3.1.9-4 2.4-1.7 2.9-.4 7.3 1.2 9.7.8 1.2 1.8 2.5 3 2.4 1.2 0 1.7-.8 3.2-.8s1.9.8 3.2.8c1.3 0 2.2-1.2 3-2.4.9-1.4 1.3-2.7 1.3-2.8 0 0-2.6-1-2.6-3.8zM14.2 5.6c.7-.8 1.1-1.9 1-3-1 0-2.1.6-2.8 1.4-.6.7-1.2 1.8-1 2.9 1.1.1 2.2-.5 2.8-1.3z"
                      />
                    </svg>
                    <span>Continue with Apple</span>
                  </span>
                </button>
                {!emailExpanded && recoveryProvider === 'apple' ? (
                  <button
                    type="button"
                    className="plain"
                    disabled={busy}
                    onClick={this.handleClearRecovery}
                    style={{ display: 'block', margin: '12px auto 0', background: 'none', border: 0, padding: 0, font: 'inherit', fontSize: '18px', cursor: 'pointer' }}
                  >
                    Use another sign-in method
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </main>
      </div>
    );
  }
}
