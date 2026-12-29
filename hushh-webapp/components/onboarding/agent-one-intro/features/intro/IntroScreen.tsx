import type { MouseEventHandler, RefObject } from 'react';
import { Headline } from '../../components/Headline/Headline';
import { Keyboard } from '../../components/Keyboard/Keyboard';
import { Mascot } from '../../components/Mascot/Mascot';
import { Screen } from '../../components/Screen/Screen';
import { INTRO } from '../../content';
import type { Device } from '../../device';
import { AgentPill } from './AgentPill/AgentPill';
import { FloatingKey } from './FloatingKey/FloatingKey';
import { OneLettering } from './OneLettering/OneLettering';
import styles from './IntroScreen.module.css';

interface IntroScreenProps {
  device: Device;
  /** Where "Create your One" leads. */
  startHref: string;
  onStart: MouseEventHandler<HTMLElement>;
  headingRef?: RefObject<HTMLHeadingElement | null> | undefined;
  motionEnabled?: boolean | undefined;
  motionPaused?: boolean | undefined;
}

/** The first screen: who One is, in one look. */
export function IntroScreen({
  device,
  startHref,
  onStart,
  headingRef,
  motionEnabled = true,
  motionPaused = false,
}: IntroScreenProps) {
  const { headline, pills, start, links } = INTRO;
  return (
    <Screen device={device} motionEnabled={motionEnabled} motionPaused={motionPaused}>
      <div className={styles.stage}>
        <div className={styles.lettering}>
          <OneLettering device={device} />
        </div>
        <FloatingKey device={device}>
          <Mascot alt="One, holding a finger to its lips" />
        </FloatingKey>
        {pills.map((pill, order) => (
          <AgentPill
            key={pill.id}
            {...pill}
            className={styles[pill.id]}
            side={pill.id === 'mail' ? 'right' : 'left'}
            order={order}
          />
        ))}
      </div>
      <Keyboard
        device={device}
        kind="links"
        main={{ words: start, href: startHref, onClick: onStart }}
        others={[
          { slot: 'left', ...links.left },
          { slot: 'below', ...links.below },
          { slot: 'right', ...links.right },
        ]}
        othersLabel="Explore One"
      >
        <Headline
          id="intro"
          device={device}
          variant="intro"
          headingRef={headingRef}
          {...headline}
        />
      </Keyboard>
    </Screen>
  );
}
