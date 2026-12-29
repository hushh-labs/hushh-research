'use client';

import type { CSSProperties, KeyboardEventHandler, ReactNode } from 'react';
import type { Device } from '../../device';
import { useFit } from '../../lib/useFit';
import { Background } from '../Background/Background';
import '../../theme/tokens.css';
import styles from './Screen.module.css';

interface ScreenProps {
  device: Device;
  motionEnabled?: boolean;
  motionPaused?: boolean;
  role?: string;
  ariaLabel?: string;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  children: ReactNode;
}

/** One full screen: the background, the stage with the mascot, and the keyboard below it. */
export function Screen({
  device,
  motionEnabled = true,
  motionPaused = false,
  role,
  ariaLabel,
  onKeyDown,
  children,
}: ScreenProps) {
  const { scale } = useFit(device);
  return (
    <div
      className={styles.screen}
      data-agent-one-onboarding="true"
      data-agent-one-intro="true"
      data-device={device}
      data-motion={motionEnabled ? 'on' : 'off'}
      data-paused={motionPaused || undefined}
      role={role}
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      style={{ '--fit': scale, zoom: scale } as CSSProperties}
    >
      <Background />
      {children}
    </div>
  );
}
