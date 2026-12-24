'use client';

import type { RefObject } from 'react';
import { DESKTOP_QUERY } from './device';
import { CarouselScreen, type Handover } from './features/carousel/CarouselScreen';
import { IntroScreen } from './features/intro/IntroScreen';
import { useMediaQuery } from './lib/useMediaQuery';

export type { Handover };

export interface AgentOneOnboardingFlowProps {
  /** 0 = splash screen, 1..4 = carousel slides. */
  step: number;
  handover?: Handover | undefined;
  headingRef?: RefObject<HTMLHeadingElement | null> | undefined;
  motionEnabled?: boolean | undefined;
  onStep: (step: number, handover?: Handover) => void;
  onFinish: () => void;
}

const hrefOf = (target: number) => (target === 0 ? '#/' : `#/${target}`);

/** Renders the complete 5-screen Confident Light onboarding flow. */
export function AgentOneOnboardingFlow({
  step,
  handover,
  headingRef,
  motionEnabled = true,
  onStep,
  onFinish,
}: AgentOneOnboardingFlowProps) {
  const device = useMediaQuery(DESKTOP_QUERY) ? 'desktop' : 'phone';

  if (step === 0) {
    return (
      <IntroScreen
        device={device}
        startHref={hrefOf(1)}
        headingRef={headingRef}
        motionEnabled={motionEnabled}
        onStart={(event) => {
          event.preventDefault();
          onStep(1);
        }}
      />
    );
  }

  return (
    <CarouselScreen
      key={`${device} ${step}`}
      device={device}
      step={step}
      handover={handover}
      hrefOf={hrefOf}
      motionEnabled={motionEnabled}
      onStep={(target, nextHandover) => onStep(target, nextHandover)}
      onSkip={onFinish}
      onFinish={onFinish}
    />
  );
}
