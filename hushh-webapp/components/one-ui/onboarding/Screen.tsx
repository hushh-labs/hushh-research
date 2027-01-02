import type { FormEventHandler, ReactNode } from 'react';
import s from './onboarding.module.css';
import { cx } from './cx';
import { Headline, type HeadlineProps } from './Headline';


type Props = HeadlineProps & {
  /** The sentence under the headline. */
  sub: ReactNode;
  tools?: ReactNode;
  className?: string;
  contentClassName?: string;
  /** A bar above the headline. */
  toast?: ReactNode;
  /** The toast is there from the start and stays: keep room for it on a short phone. */
  told?: boolean;
  /** Blue icons and links. */
  blue?: boolean;
  /** The middle reaches down to the key, and its own keys lie over the shadow. */
  full?: boolean;
  /** The large key at the bottom. */
  action: ReactNode;
  /** Makes the middle and the key one form, so that Enter works. */
  onSubmit?: FormEventHandler<HTMLFormElement>;
  children: ReactNode;
};

/** Shared onboarding layout: the paper, the header keys, the headline, the middle and the key. */
export function Screen({ first, word, rolls, sub, titleLabel, tools, className, contentClassName, toast, told, blue, full, action, onSubmit, children }: Props) {
  const inside = (
    <>
      <div className={s.head}>
        <Headline titleLabel={titleLabel} first={first} word={word} rolls={rolls} />
        <div className={s.sub}>
          <div className={s.s}>{sub}</div>
        </div>
      </div>
      <div className={cx(s.body, full && s.over)}>
        <div className={cx(s.form, full && s.full, contentClassName)}>{children}</div>
      </div>
      <div className={s.foot}>{action}</div>
    </>
  );
  return (
    <div className={cx(s.screen, className, blue && s.blue, told && s.told)}>
      <div className={s.paper} aria-hidden="true">
        <div className={s.glowLeft} />
        <div className={s.glowRight} />
        <div className={s.glowMiddle} />
        <div className={s.grid} />
        <div className={s.grain} />
      </div>
      {tools}
      {toast}
      {onSubmit ? <form className={s.frame} noValidate onSubmit={onSubmit}>{inside}</form> : <div className={s.frame}>{inside}</div>}
    </div>
  );
}
