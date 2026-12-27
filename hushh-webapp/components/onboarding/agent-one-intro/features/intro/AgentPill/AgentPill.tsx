import type { CSSProperties } from 'react';
import { Icon } from '../../../components/icons';
import type { PillText } from '../../../content';
import { COLOR, TONE } from '../../../theme/colors';
import styles from './AgentPill.module.css';

interface AgentPillProps extends PillText {
  /** The side of the mascot the pill stands on. Its pointer is on the other side of the pill. */
  side: 'left' | 'right';
  /** Pills come in one after the other. */
  order: number;
  /** Sets the place on the screen. */
  className?: string | undefined;
}

/** A small label that shows one thing One can do, like a named cursor on a shared page. */
export function AgentPill({ label, icon, tone, side, order, className = '' }: AgentPillProps) {
  const { top, face, side: edge } = TONE[tone];
  return (
    <div
      className={`${styles.place} ${styles[side]} ${className}`}
      style={{ animationDelay: `${0.15 * (order + 1)}s` }}
    >
      <svg className={styles.pointer} viewBox="0 0 22 22" aria-hidden="true">
        <path
          d={side === 'left' ? 'M20 2 2 8.5l8 3.5 3.5 8z' : 'M2 2l18 6.5-8 3.5-3.5 8z'}
          fill={face}
          stroke={COLOR.lightText}
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
      <div
        className={styles.pill}
        style={{ '--top': top, '--face': face, '--edge': edge } as CSSProperties}
      >
        <Icon className={styles.icon} name={icon} />
        <span>{label}</span>
      </div>
    </div>
  );
}
