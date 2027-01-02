import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import s from './account-setup.module.css';
import { cx } from '../onboarding/cx';
import { arrow } from './icons';

type Look = {
  /** black: goes on. gold: the second way. rust: cannot be taken back. pale: not ready yet, still pressed down. */
  tone: 'black' | 'gold' | 'rust' | 'pale';
  /** No arrow behind the words. */
  bare?: boolean;
  children: ReactNode;
};

const Cap = ({ tone, bare, children }: Look) => (
  <>
    <span className={s.side} aria-hidden="true" />
    {/* a new face for each tone, so that it swings up and does not slide */}
    <span className={s.face} key={tone}>
      <span>{children}</span>
      {!bare && arrow}
    </span>
  </>
);

type ButtonProps = ComponentPropsWithoutRef<'button'> & Look & {
  /** It was pale, and comes up with a little swing when it is ready. */
  rises?: boolean;
};

export const Key = ({ tone, bare, rises, children, className, ...button }: ButtonProps) => (
  <button type="button" {...button} aria-disabled={tone === 'pale' || button.disabled || undefined} className={cx(s.key, s[tone], rises && tone !== 'pale' && s.rises, className)}>
    <Cap tone={tone} bare={bare}>{children}</Cap>
  </button>
);
