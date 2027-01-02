import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import s from './onboarding.module.css';
import { cx } from './cx';
import { arrow } from './icons';

type Look = {
  /** black: goes on. gold: the second way. pale: not ready yet, still pressed down. */
  tone: 'black' | 'gold' | 'pale';
  /** A sign in front of the words, in place of the arrow behind them. */
  sign?: ReactNode;
  /** No arrow and no sign. */
  bare?: boolean;
  children: ReactNode;
};

const Cap = ({ tone, sign, bare, children }: Look) => (
  <>
    <span className={s.side} aria-hidden="true" />
    {/* a new face for each tone, so that it swings up and does not slide */}
    <span className={s.face} key={tone}>
      {sign}
      <span>{children}</span>
      {!sign && !bare && arrow}
    </span>
  </>
);

type ButtonProps = ComponentPropsWithoutRef<'button'> & Look & {
  /** It was pale, and comes up with a little swing when it turns black. */
  rises?: boolean;
};

export const Key = ({ tone, sign, bare, rises, children, ...button }: ButtonProps) => (
  <button type="button" {...button} aria-disabled={tone === 'pale' || undefined} className={cx(s.key, s[tone], rises && tone === 'black' && s.rises, button.className)}>
    <Cap tone={tone} sign={sign} bare={bare}>{children}</Cap>
  </button>
);
