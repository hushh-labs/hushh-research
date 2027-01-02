import { useEffect, useState, type ReactNode } from "react";
import { Screen } from "../one-ui/onboarding/Screen";
import { Key } from "../one-ui/onboarding/Key";
import { Toast } from "../one-ui/onboarding/Toast";
import { care, copy, done, download, key } from "../one-ui/onboarding/icons";
import { cx } from "../one-ui/onboarding/cx";
import s from "../one-ui/onboarding/onboarding.module.css";

type Props = {
  recoveryKey: string;
  busy: boolean;
  blocked: boolean;
  copied: boolean;
  onCopy: () => Promise<void>;
  onDownload: () => Promise<boolean>;
  onContinue: () => Promise<void>;
  children: ReactNode;
};

/** The owner-scoped vault flow controls disclosure, interruption and unlock. */
export function RecoveryDisclosure({
  recoveryKey, busy, blocked, copied, onCopy, onDownload, onContinue, children,
}: Props) {
  const [downloaded, setDownloaded] = useState(false);
  useEffect(() => {
    if (!downloaded) return;
    const timer = window.setTimeout(() => setDownloaded(false), 3000);
    return () => window.clearTimeout(timer);
  }, [downloaded]);

  return (
    <Screen first="Save your" word="recovery key" blue
      sub="If you forget your password, this key can help you get back in."
      toast={(copied || downloaded) && <Toast icon={done} now
        text={copied ? "Recovery key copied." : "Recovery key exported."} />}
      action={<Key tone="black" data-vault-recovery-cta disabled={blocked} onClick={onContinue}>
        {busy ? "Opening" : "I’ve saved my recovery key"}
      </Key>}
    >
      <div data-vault-recovery-key className={s.g}>
        <div className={cx(s.above, s.b)}>
          <span className={s.t}>Recovery key</span>
        </div>
        <div className={s.rows}>
          <div data-vault-recovery-code className={s.tall}>
            {key}
            <span dir="ltr" className={cx(s.t, s.secret)}>{recoveryKey}</span>
          </div>
          <div data-vault-recovery-actions className={s.pair}>
            <button type="button" className={s.half} disabled={busy} onClick={() => { setDownloaded(false); void onCopy(); }}>
              {copy}<span className={s.t}>Copy</span>
            </button>
            <button type="button" className={s.half} disabled={busy}
              onClick={async () => setDownloaded(await onDownload())}>
              {download}<span className={s.t}>Download</span>
            </button>
          </div>
        </div>
        <p className={s.b}>Store it somewhere safe, separate from this device.</p>
      </div>
      <div data-vault-recovery-warning className={cx(s.note, s.care)}>
        {care}
        <span className={s.t}>Save this now. You won’t see it again.</span>
      </div>
      {children}
    </Screen>
  );
}
