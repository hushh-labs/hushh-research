import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Headline } from '../../components/Headline/Headline';
import { Keyboard, type OtherKey } from '../../components/Keyboard/Keyboard';
import type { KeySlot } from '../../components/Keyboard/layouts';
import { Screen } from '../../components/Screen/Screen';
import { CAROUSEL, SLIDES } from '../../content';
import type { Device } from '../../device';
import { LEAVE_MS, RIDE } from './Ride/measures';
import { Ride, type Way } from './Ride/Ride';
import styles from './CarouselScreen.module.css';

/** What the next slide has to know to go on with the same ride. */
export interface Handover {
  way: Way;
  from: number;
}

interface CarouselScreenProps {
  device: Device;
  /** 1 to 4. */
  step: number;
  handover?: Handover | undefined;
  hrefOf: (step: number) => string;
  onStep: (step: number, handover: Handover) => void;
  onSkip?: (() => void) | undefined;
  /**
   * Runs when One has left the screen after "Get started". Without it there is no next screen
   * yet, and One comes round again.
   */
  onFinish?: (() => void) | undefined;
  motionEnabled?: boolean | undefined;
}

const STEP_SLOTS = ['step1', 'step2', 'step3', 'step4'] as const satisfies readonly KeySlot[];

/** Four slides that tell in plain words what One does for you. */
export function CarouselScreen({
  device,
  step,
  handover,
  hrefOf,
  onStep,
  onSkip,
  onFinish,
  motionEnabled = true,
}: CarouselScreenProps) {
  const { seconds, start, inViewUntil } = RIDE[device];
  const belt = useRef<HTMLDivElement>(null);
  const [lap, setLap] = useState(0);
  const [isLeaving, setIsLeaving] = useState(false);

  // The ride goes on from where the last slide left it, as long as One is still in view.
  const goesOn = lap === 0 && handover !== undefined && handover.from < inViewUntil;
  const { way, from } = goesOn ? handover : { way: 'new' as const, from: start };

  useEffect(() => {
    if (!isLeaving) return;
    const timer = setTimeout(() => {
      setIsLeaving(false);
      if (onFinish) onFinish();
      else setLap((count) => count + 1);
    }, LEAVE_MS);
    return () => clearTimeout(timer);
  }, [isLeaving, onFinish]);

  const slide = SLIDES[step - 1];
  if (!slide) throw new Error(`There is no slide ${step}`);

  const advance = (target: number) => {
    if (isLeaving || target < 1 || target > SLIDES.length || target === step) return;
    const ridden = Number(belt.current?.getAnimations?.()[0]?.currentTime ?? 0) / 1000;
    onStep(target, {
      way: target > step ? 'next' : 'back',
      from: Math.round(((ridden + from) % seconds) * 100) / 100,
    });
  };
  const goTo = (target: number) => (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return; // opens in a new tab
    event.preventDefault();
    advance(target);
  };
  const leave = (event: MouseEvent) => {
    event.preventDefault();
    if (isLeaving) return;
    if (!motionEnabled && onFinish) {
      onFinish();
      return;
    }
    setIsLeaving(true);
  };
  const handleSkip = (event: MouseEvent) => {
    event.preventDefault();
    if (isLeaving) return;
    onSkip?.();
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' && step > 1) advance(step - 1);
    else if (event.key === 'ArrowRight' && step < SLIDES.length) advance(step + 1);
  };

  const isLast = step === SLIDES.length;
  const others: OtherKey[] = [
    ...(step > 1
      ? [{ slot: 'left' as const, label: CAROUSEL.back, href: hrefOf(step - 1), onClick: goTo(step - 1) }]
      : []),
    { slot: 'right', label: CAROUSEL.skip, href: '#skip', onClick: handleSkip },
    ...STEP_SLOTS.map((slot, i): OtherKey => {
      const target = i + 1;
      const isCurrent = target === step;
      const name = CAROUSEL.stepLabel(target, SLIDES.length);
      return { slot, name, isCurrent, href: hrefOf(target), ...(!isCurrent && { onClick: goTo(target) }) };
    }),
  ];

  return (
    <Screen
      device={device}
      motionEnabled={motionEnabled}
      role="region"
      ariaLabel="Meet Agent One"
      onKeyDown={handleKeyDown}
    >
      <div className={styles.stage}>
        <Ride
          key={lap}
          device={device}
          slide={slide}
          before={SLIDES[step - 2]}
          after={SLIDES[step]}
          way={way}
          from={from}
          isLeaving={isLeaving}
          beltRef={belt}
        />
      </div>
      <Keyboard
        device={device}
        kind="steps"
        main={
          isLast
            ? {
                words: CAROUSEL.finish,
                href: '#start',
                onClick: leave,
                voiceControlId: 'onboarding_claim_one',
              }
            : { words: CAROUSEL.next, href: hrefOf(step + 1), onClick: goTo(step + 1) }
        }
        others={others}
        othersLabel="Move through the screens"
      >
        <Headline
          id={slide.id}
          device={device}
          variant="slide"
          activeSlideHeading
          {...slide.headline}
        />
        <p className={styles.text}>
          {device === 'phone' ? (
            <>
              {slide.text[0]}
              <br />
              {slide.text[1]}
            </>
          ) : (
            slide.text.join(' ')
          )}
        </p>
      </Keyboard>
    </Screen>
  );
}
