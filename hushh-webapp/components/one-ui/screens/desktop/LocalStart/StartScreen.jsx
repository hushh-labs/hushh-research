import Paper, { Key } from './Paper';

/** The first step in the desktop app: use One on this computer. */
export default function StartScreen({ busy, failed, termsHref, privacyHref, onStartLocal, onBack }) {
  return (
    <Paper title="Start with One" onBack={onBack}>
      <p className="s">
        Use One on this computer without an account. Your chats and files stay here, and it works without the internet.
      </p>
      <p className="b">Signing in, to use One on your phone too, isn’t in this app yet.</p>
      <div className="keys">
        <Key disabled={busy} onClick={onStartLocal}>
          Start Local
        </Key>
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
