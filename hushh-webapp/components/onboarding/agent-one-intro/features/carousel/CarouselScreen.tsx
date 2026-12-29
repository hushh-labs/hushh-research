import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { Headline } from '../../components/Headline/Headline';
import { Keyboard, type OtherKey } from '../../components/Keyboard/Keyboard';
import type { KeySlot } from '../../components/Keyboard/layouts';
import { Screen } from '../../components/Screen/Screen';
import { CAROUSEL, SLIDES, type Slide } from '../../content';
import type { Device } from '../../device';
import { LEAVE_MS, RIDE } from './Ride/measures';
import { Ride, riddenFor, type Line } from './Ride/Ride';
import styles from './CarouselScreen.module.css';

/** What the next slide has to know to go on with the same ride. */
export interface Handover {
  /** The moment of the round the ride has come to. */
  from: number;
  /** Seconds since the ride began. */
  moment: number;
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
  motionPaused?: boolean | undefined;
}

const STEP_SLOTS = ['step1', 'step2', 'step3', 'step4'] as const satisfies readonly KeySlot[];

/** `out`: riding off after "Get started". `gone`: off the screen. `back`: called back on the way. */
type Leave = 'no' | 'out' | 'gone' | 'back';

function slideAt(step: number): Slide {
  const slide = SLIDES[step - 1];
  if (!slide) throw new Error(`There is no slide ${step}`);
  return slide;
}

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
  motionPaused = false,
}: CarouselScreenProps) {
  const { seconds, start, inViewUntil } = RIDE[device];
  const belt = useRef<HTMLDivElement>(null);
  const [leave, setLeave] = useState<Leave>('no');
  const finishedAt = useRef<number>(undefined);

  // One ride goes on through all four slides as long as One is still in view. Only when it is
  // not, One rolls in again.
  const [ride, setRide] = useState<{ number: number; step: number; line: Line; gone?: Line }>({
    number: 0,
    step,
    line: { id: 0, slide: slideAt(step), moment: 0 },
  });
  if (ride.step !== step) {
    const slide = slideAt(step);
    if (handover !== undefined && handover.from < inViewUntil) {
      const line = { id: ride.line.id + 1, slide, moment: handover.moment };
      setRide({ ...ride, step, line, gone: ride.line });
    } else {
      setRide({ number: ride.number + 1, step, line: { id: 0, slide, moment: 0 } });
      setLeave('no');
    }
  }

  const slide = slideAt(step);

  const finish = () => {
    if (!onFinish) {
      // There is no next screen, so One comes round again.
      setLeave('no');
      setRide({ number: ride.number + 1, step, line: { id: 0, slide, moment: 0 } });
      return;
    }
    // One stays away while the next screen opens, and an impatient tap does not open it twice.
    setLeave('gone');
    if (finishedAt.current !== undefined && performance.now() - finishedAt.current < LEAVE_MS) return;
    finishedAt.current = performance.now();
    onFinish();
  };
  const finishAfterLeave = useEffectEvent(finish);

  useEffect(() => {
    if (leave !== 'out') return;
    const timer = setTimeout(() => finishAfterLeave(), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [leave]);

  const advance = (target: number) => {
    if (target < 1 || target > SLIDES.length || target === step) return;
    if (leave === 'out' || leave === 'gone') setLeave('back');
    const moment = riddenFor(belt.current);
    onStep(target, {
      from: Math.round(((moment + start) % seconds) * 100) / 100,
      moment,
    });
  };
  const goTo = (target: number) => (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return; // opens in a new tab
    event.preventDefault();
    advance(target);
  };
  const handleStart = (event: MouseEvent) => {
    event.preventDefault();
    // A second tap does not wait for One.
    if (leave === 'out' || leave === 'gone' || (!motionEnabled && onFinish)) finish();
    else setLeave('out');
  };
  const handleSkip = (event: MouseEvent) => {
    event.preventDefault();
    if (leave === 'out' || leave === 'gone') finish();
    else onSkip?.();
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
      motionPaused={motionPaused}
      role="region"
      ariaLabel="Meet Agent One"
      onKeyDown={handleKeyDown}
    >
      <div className={styles.stage}>
        <Ride
          key={ride.number}
          device={device}
          line={ride.line}
          gone={ride.gone}
          leave={leave}
          onBack={() => setLeave('no')}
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
                onClick: handleStart,
                voiceControlId: 'onboarding_claim_one',
              }
            : { words: CAROUSEL.next, href: hrefOf(step + 1), onClick: goTo(step + 1) }
        }
        others={others}
        othersLabel="Move through the screens"
      >
        <Headline
          key={slide.id}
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
