'use client';

import { useEffect, useSyncExternalStore, type RefObject } from 'react';
import { scheduleIdleSteps } from '@/lib/perf/idle-scheduler';
import { loadWelcomeArtwork } from '../OneWelcomeStory';
import { DESKTOP_QUERY, type Device } from './device';
import { CarouselScreen, type Handover } from './features/carousel/CarouselScreen';
import { SKATEBOARD_SRC } from './features/carousel/Ride/Skater';
import { IntroScreen } from './features/intro/IntroScreen';
import { loadPicture } from './lib/loadPicture';
import { loadFonts } from './lib/useFontReady';
import { useMediaQuery } from './lib/useMediaQuery';
import styles from './OnboardingFlow.module.css';

export type { Handover };

export interface AgentOneOnboardingFlowProps {
  /** 0 = splash screen, 1..4 = carousel slides. */
  step: number;
  handover?: Handover | undefined;
  headingRef?: RefObject<HTMLHeadingElement | null> | undefined;
  motionEnabled?: boolean | undefined;
  /** Everything stands still where it is, for as long as nobody can see it. */
  motionPaused?: boolean | undefined;
  onStep: (step: number, handover?: Handover) => void;
  onFinish: () => void;
}

const hrefOf = (target: number) => (target === 0 ? '#/' : `#/${target}`);
const subscribeNoop = () => () => {};

/** Renders the complete 5-screen Confident Light onboarding flow without a Frame-1 SSR jump. */
export function AgentOneOnboardingFlow({
  step,
  handover,
  headingRef,
  motionEnabled = true,
  motionPaused = false,
  onStep,
  onFinish,
}: AgentOneOnboardingFlowProps) {
  const isHydrated = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  const showPhone = !isHydrated || !isDesktop;
  const showDesktop = !isHydrated || isDesktop;

  // What the next screen shows is fetched while this one is at rest, not at the tap.
  const isIntro = step === 0;
  useEffect(
    () =>
      scheduleIdleSteps(
        isIntro ? [loadFonts, () => loadPicture({ src: SKATEBOARD_SRC })] : [loadWelcomeArtwork],
      ),
    [isIntro],
  );

  const renderFor = (device: Device) => {
    if (isIntro) {
      return (
        <IntroScreen
          device={device}
          startHref={hrefOf(1)}
          headingRef={isHydrated ? headingRef : undefined}
          motionEnabled={motionEnabled}
          motionPaused={motionPaused}
          onStart={(event) => {
            event.preventDefault();
            onStep(1);
          }}
        />
      );
    }

    return (
      <CarouselScreen
        device={device}
        step={step}
        handover={handover}
        hrefOf={hrefOf}
        motionEnabled={motionEnabled}
        motionPaused={motionPaused}
        onStep={(target, nextHandover) => onStep(target, nextHandover)}
        onSkip={onFinish}
        onFinish={onFinish}
      />
    );
  };

  return (
    <div className={styles.responsiveRoot}>
      {showPhone ? (
        <div key="phone" className={styles.phoneOnly}>
          {renderFor('phone')}
        </div>
      ) : null}
      {showDesktop ? (
        <div key="desktop" className={styles.desktopOnly}>
          {renderFor('desktop')}
        </div>
      ) : null}
    </div>
  );
}
