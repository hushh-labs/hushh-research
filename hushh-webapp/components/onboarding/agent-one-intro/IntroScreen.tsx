'use client';

import type { RefObject } from 'react';
import { AgentPill } from './AgentPill/AgentPill';
import { Backdrop } from './Backdrop/Backdrop';
import { INTRO_CONTENT } from './content';
import { Headline } from './Headline/Headline';
import { Keyboard } from './Keyboard/Keyboard';
import { COMPACT_QUERY, DESKTOP_QUERY, type IntroLayout } from './layout';
import { Mascot } from './Mascot/Mascot';
import { OneLettering } from './OneLettering/OneLettering';
import { useMediaQuery } from './useMediaQuery';
import './tokens.css';
import styles from './IntroScreen.module.css';

export interface IntroScreenProps {
  /** Runs when the visitor presses "Create your One". */
  onCreate: () => void;
  /** Optional heading ref for returning focus when unwinding Back. */
  headingRef?: RefObject<HTMLHeadingElement | null>;
  /** Honors reduced-motion and tab visibility preferences when provided. */
  motionEnabled?: boolean;
}

export function IntroScreen({ onCreate, headingRef, motionEnabled = true }: IntroScreenProps) {
  const layout: IntroLayout = useMediaQuery(DESKTOP_QUERY) ? 'desktop' : 'phone';
  const isCompact = useMediaQuery(COMPACT_QUERY);
  const { headline, pills, links } = INTRO_CONTENT;

  return (
    <div
      className={styles.screen}
      data-agent-one-intro="true"
      data-layout={layout}
      data-motion={motionEnabled ? 'on' : 'off'}
    >
      <Backdrop layout={layout} />

      <div className={styles.art}>
        <span className={styles.floor} aria-hidden="true" />
        <span className={styles.contact} aria-hidden="true" />
        <div className={styles.lettering}>
          <OneLettering layout={layout} />
        </div>
        <div className={styles.mascot}>
          <Mascot />
        </div>
        <ul className={styles.pills} aria-label="Things One can help with">
          {pills.map(({ id, label, Icon }, index) => (
            <li key={id} className={styles[id]}>
              <AgentPill
                label={label}
                Icon={Icon}
                pointer={id === 'mail' ? 'left' : 'right'}
                order={index}
              />
            </li>
          ))}
        </ul>
      </div>

      <section className={styles.lower}>
        <Headline layout={layout} headingRef={headingRef} {...headline} />
        <Keyboard size={isCompact ? 'compact' : layout} links={links} onCreate={onCreate} />
      </section>
    </div>
  );
}
