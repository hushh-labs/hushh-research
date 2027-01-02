import type { ReactNode } from 'react';
import s from './account-setup.module.css';
import { cx } from '../onboarding/cx';
import { Headline, type HeadlineProps } from '../onboarding/Headline';
import onboarding from '../onboarding/onboarding.module.css';
import { back as backSign } from './icons';

type Props = HeadlineProps & {
  sub: ReactNode;
  back?: () => void;
  backDisabled?: boolean;
  backTestId?: string;
  className?: string;
  steps?: ReactNode;
  full?: boolean;
  action: ReactNode;
  children: ReactNode;
};

/** What the screens share: the paper, the header keys, the headline, the middle and the key. */
export function Screen({
  first, word, sub, back, backDisabled, backTestId, className, steps, full, action, titleLabel, children,
}: Props) {
  const inside = (
    <>
      <div className={cx(s.head, onboarding.head)}>
        <Headline first={first} word={word} titleLabel={titleLabel} />
        <div className={s.sub}>
          <p className={s.s}>{sub}</p>
        </div>
      </div>
      <div className={cx(s.body, full && s.full)}>
        <div className={cx(s.form, full && s.full)}>{children}</div>
      </div>
      {action != null && <div className={s.foot}>{action}</div>}
    </>
  );

  return (
    <div data-account-setup="" className={cx(s.screen, onboarding.screen, className)}>
      <div className={s.paper} aria-hidden="true">
        <div className={s.glowLeft} />
        <div className={s.glowRight} />
        <div className={s.glowMiddle} />
        <div className={s.grid} />
        <div className={s.grain} />
      </div>
      {steps}
      {back && <button type="button" className={cx(s.tool, s.corner, s.left)} data-testid={backTestId} aria-label="Back" onClick={back} disabled={backDisabled}>{backSign}</button>}
      <div className={s.frame}>{inside}</div>
    </div>
  );
}
