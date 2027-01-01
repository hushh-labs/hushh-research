import OneSign from '../../../art/OneSign';
import '../../onboarding/Flow1Login/desktop.css';
import './local-start.css';

/** The paper of the sign-in screen, with One on top and room for a few keys below. */
export default function Paper({ onBack, title, children }) {
  return (
    <div className="one-ui flow1-login-desktop local-start">
      <main>
        <div className="paper" aria-hidden="true">
          <div className="grid" />
          <div className="grain" />
        </div>
        {onBack ? (
          <button type="button" className="tool nib" aria-label="Go back" onClick={onBack}>
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m14.5 5.5-6.5 6.5 6.5 6.5" />
            </svg>
          </button>
        ) : null}
        <div className="column">
          <svg className="sign" viewBox="186 139 646 694" fill="none" aria-hidden="true">
            <OneSign />
          </svg>
          <h1 className="draft" tabIndex={-1} ref={focusHeading}>
            {title}
          </h1>
          {children}
        </div>
      </main>
    </div>
  );
}

const focusHeading = (heading) => heading?.focus({ preventScroll: true });

export function Key({ gold = false, disabled = false, onClick, children }) {
  return (
    <button type="button" className={`cta${gold ? ' rose' : ''}`} disabled={disabled} onClick={onClick}>
      <span className="side" aria-hidden="true" />
      <span className="face">
        <span>{children}</span>
      </span>
    </button>
  );
}
