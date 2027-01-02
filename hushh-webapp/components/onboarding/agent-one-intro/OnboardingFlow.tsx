'use client';

import type { KeyboardEvent, MouseEvent } from 'react';
import ScreenFrame from '@/components/one-ui/lib/ScreenFrame';
import * as intro from '@/components/one-ui/screens/onboarding/Intro';
import { to } from '@/components/one-ui/nav';
import { Carousel } from '@/components/one-ui/screens/onboarding/Carousel/Carousel';
import { ROUTES } from '@/lib/navigation/routes';

export interface AgentOneOnboardingFlowProps {
  /** 0 = splash screen, 1..4 = carousel slides. */
  step: number;
  motionEnabled?: boolean | undefined;
  /** Everything stands still where it is, for as long as nobody can see it. */
  motionPaused?: boolean | undefined;
  onStep: (step: number) => void;
  onFinish: () => void;
}

const stories = [1, 2, 3, 4] as const;
const links = {
  1: to('Carousel1'),
  2: to('Carousel2'),
  3: to('Carousel3'),
  4: to('Carousel4'),
  skip: ROUTES.LOGIN,
  start: ROUTES.LOGIN,
};

export function storyStep(hash: string) {
  return stories.find((story) => links[story] === hash) ?? 0;
}

export function storyHash(step: number) {
  const story = stories.find((n) => n === step);
  return story ? links[story] : '';
}

export function AgentOneOnboardingFlow({
  step,
  motionEnabled = true,
  motionPaused = false,
  onStep,
  onFinish,
}: AgentOneOnboardingFlowProps) {
  const story = stories.find((n) => n === step);

  function handleSplash(event: MouseEvent<HTMLDivElement>) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    const href = (event.target as Element).closest('a')?.getAttribute('href');
    if (href === links[1] || href === ROUTES.LOGIN) {
      event.preventDefault();
      if (href === links[1]) onStep(1);
      else onFinish();
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!story || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.key === 'ArrowLeft' && story > 1) {
      event.preventDefault();
      onStep(story - 1);
    } else if (event.key === 'ArrowRight' && story < 4) {
      event.preventDefault();
      onStep(story + 1);
    }
  }

  return (
    <div
      className="fixed inset-0 z-10 overflow-y-auto overflow-x-hidden bg-[#faf6f0]"
      role={story ? 'region' : undefined}
      aria-label={story ? 'Meet Agent One' : undefined}
      data-agent-one-onboarding="true"
      data-agent-one-intro={!story ? 'true' : undefined}
      data-motion={motionEnabled ? 'on' : 'off'}
      data-motion-paused={motionPaused ? 'true' : undefined}
      onClick={story ? undefined : handleSplash}
      onKeyDown={handleKeyDown}
    >
      {story ? (
        <Carousel
          step={story}
          links={links}
          onNavigate={(key) => typeof key === 'number' ? onStep(key) : onFinish()}
        />
      ) : (
        <ScreenFrame name="Intro" screen={intro} device={undefined} />
      )}
    </div>
  );
}
