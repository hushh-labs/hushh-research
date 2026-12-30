'use client';

import { useCallback, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';
import ScreenFrame from '@/components/one-ui/lib/ScreenFrame';
import * as intro from '@/components/one-ui/screens/onboarding/Intro';
import * as carousel1 from '@/components/one-ui/screens/onboarding/Carousel1';
import * as carousel2 from '@/components/one-ui/screens/onboarding/Carousel2';
import * as carousel3 from '@/components/one-ui/screens/onboarding/Carousel3';
import * as carousel4 from '@/components/one-ui/screens/onboarding/Carousel4';
import type { Handover } from './features/carousel/CarouselScreen';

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

const SCREENS = [
  { name: 'Intro', screen: intro },
  { name: 'Carousel1', screen: carousel1 },
  { name: 'Carousel2', screen: carousel2 },
  { name: 'Carousel3', screen: carousel3 },
  { name: 'Carousel4', screen: carousel4 },
] as const;

const HASH_TO_STEP: Readonly<Record<string, number>> = {
  '#/splash': 0,
  '#/intro/plan-your-day': 1,
  '#/intro/find-your-files': 2,
  '#/intro/stay-in-touch': 3,
  '#/intro/you-decide': 4,
};

/** Renders the 5-screen Ink and Gold onboarding flow (Splash + 4 Carousel slides) using exact ScreenFrame screens. */
export function AgentOneOnboardingFlow({
  step,
  motionEnabled = true,
  motionPaused = false,
  onStep,
  onFinish,
}: AgentOneOnboardingFlowProps) {
  const index = Math.max(0, Math.min(4, step));
  const current = SCREENS[index] ?? SCREENS[0];

  const handleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      const anchor = (event.target as Element | null)?.closest('a');
      if (!anchor) return;
      const href = anchor.getAttribute('href') || '';
      if (href === '/login') {
        event.preventDefault();
        onFinish();
        return;
      }
      const targetStep = HASH_TO_STEP[href];
      if (typeof targetStep === 'number') {
        event.preventDefault();
        onStep(targetStep);
      }
    },
    [onFinish, onStep],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (index < 1) return;
      if (event.key === 'ArrowLeft' && index > 1) {
        event.preventDefault();
        onStep(index - 1);
      } else if (event.key === 'ArrowRight' && index < 4) {
        event.preventDefault();
        onStep(index + 1);
      }
    },
    [index, onStep],
  );

  return (
    <div
      className="fixed inset-0 z-10 overflow-y-auto overflow-x-hidden bg-[#faf6f0]"
      role={index >= 1 ? 'region' : undefined}
      aria-label={index >= 1 ? 'Meet Agent One' : undefined}
      data-agent-one-onboarding="true"
      data-agent-one-intro={index === 0 ? 'true' : undefined}
      data-motion={motionEnabled ? 'on' : 'off'}
      data-motion-paused={motionPaused ? 'true' : undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      <ScreenFrame name={current.name} screen={current.screen} device={undefined} />
    </div>
  );
}
