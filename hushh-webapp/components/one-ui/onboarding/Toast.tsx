import type { ReactNode } from 'react';
import s from './onboarding.module.css';
import { cx } from './cx';
import { cross } from './icons';

type Props = {
  icon: ReactNode;
  text: string;
  /** Drops in at once. Without it, it waits a moment for the screen to appear. */
  now?: boolean;
  /** Shows a cross. */
  onClose?: () => void;
};

/** A bar that drops in above the headline and says one thing. */
export const Toast = ({ icon, text, now, onClose }: Props) => (
  <div role="status" className={cx(s.note, s.toast, now && s.now)}>
    {icon}
    <span className={s.t}>{text}</span>
    {onClose && (
      <button type="button" className={cx(s.tool, s.in)} aria-label="Close" onClick={onClose}>
        {cross}
      </button>
    )}
  </div>
);
