import type { ComponentType, SVGProps } from 'react';
import styles from './AgentPill.module.css';

interface AgentPillProps {
  label: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  /** Side of the pill where the small cursor sits, pointing at the mascot. */
  pointer: 'left' | 'right';
  /** Place in the entrance sequence, from 0. */
  order: number;
}

const POINTER_PATH = {
  left: 'M2 2l18 6.5-8 3.5-3.5 8z',
  right: 'M20 2 2 8.5l8 3.5 3.5 8z',
} as const;

export function AgentPill({ label, Icon, pointer, order }: AgentPillProps) {
  return (
    <div
      className={styles.pill}
      data-pointer={pointer}
      style={{ animationDelay: `${(0.15 * (order + 1)).toFixed(2)}s` }}
    >
      <svg className={styles.pointer} viewBox="0 0 22 22" aria-hidden="true">
        <path d={POINTER_PATH[pointer]} />
      </svg>
      <Icon className={styles.icon} />
      {label}
    </div>
  );
}
