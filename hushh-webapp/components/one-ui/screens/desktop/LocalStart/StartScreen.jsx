import Paper, { Key } from './Paper';

/** The first step in the desktop app: start on this computer, or sign in. `unavailable` says why only signing in works. */
export default function StartScreen({ unavailable, busy, failed, termsHref, privacyHref, onStartLocal, onSignIn, onBack }) {
  return (
    <Paper title="Start with One" onBack={onBack}>
      <p className="s">
        {unavailable
          ? `${unavailable} Sign in to use One in the cloud.`
          : 'Use One on this computer without an account. Your chats and files stay here, and it works without the internet.'}
      </p>
      <div className="keys">
        {unavailable ? (
          <Key onClick={onSignIn}>Sign in to your One account</Key>
        ) : (
          <>
            <Key disabled={busy} onClick={onStartLocal}>
              Start Local
            </Key>
            <button type="button" className="plain" disabled={busy} onClick={onSignIn}>
              Sign in to your One account
            </button>
          </>
        )}
      </div>
      {failed ? (
        <p className="b" role="alert">
          One couldn’t save to this computer. Check that there is free space, then try again.
        </p>
      ) : (
        <p className="b">
          By continuing you agree to our{' '}
          <a className="plain" href={termsHref}>
            Terms
          </a>{' '}
          and{' '}
          <a className="plain" href={privacyHref}>
            Privacy Policy
          </a>
          .
        </p>
      )}
    </Paper>
  );
}
