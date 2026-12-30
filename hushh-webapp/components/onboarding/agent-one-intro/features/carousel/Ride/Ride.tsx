import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import type { Slide } from '../../../content';
import type { Device } from '../../../device';
import { useOnePerFrame } from '../../../lib/useOnePerFrame';
import { RIDE } from './measures';
import { Skater } from './Skater';
import { Rope, TowLine } from './TowLine';
import motion from './motion.module.css';
import styles from './Ride.module.css';

/** One set of banners on the tow line. */
export interface Line {
  /** Counts the sets of one ride, from 0. */
  id: number;
  slide: Slide;
  /** The moment of the ride it was hung up at, in seconds. The first one was there from the start. */
  moment: number;
}

interface RideProps {
  device: Device;
  line: Line;
  /** After Next or Back the ride goes on, and only the banners change. These are the old ones. */
  gone: Line | undefined;
  /** One rides off the screen to the right, or is on the way back from there. */
  leave: 'no' | 'out' | 'gone' | 'back';
  onBack: () => void;
  beltRef: RefObject<HTMLDivElement | null>;
}

/** Seconds since the ride began, without the time it stood still. */
export const riddenFor = (belt: HTMLDivElement | null) =>
  Number(belt?.getAnimations?.()[0]?.currentTime ?? 0) / 1000;

/**
 * One rolls slowly from left to right and tows three banners. The belt carries the same picture
 * three times, one round apart, so there is always a next one coming.
 */
export function Ride({ device, line, gone, leave, onBack, beltRef }: RideProps) {
  const leaving = useRef<HTMLDivElement>(null);
  const isComingBack = leave === 'back';
  const [flown, setFlown] = useState<Line>();
  const now = useCallback(() => riddenFor(beltRef.current), [beltRef]);
  // One comes from outside the screen, so the words and the keys may go first.
  const isOn = useOnePerFrame(1, now).length > 0;

  // Called back on the way out, One turns round where it is instead of jumping.
  useLayoutEffect(() => {
    const animation = leaving.current?.getAnimations?.()[0];
    if (!isComingBack || !animation) return;
    animation.reverse();
    return () => {
      if (animation.playState !== 'finished' && animation.playState !== 'idle') animation.reverse();
    };
  }, [isComingBack]);

  if (!isOn) return null;
  return (
    <div
      className={styles.ride}
      data-leaving={leave === 'no' ? undefined : true}
      style={{ '--from': RIDE[device].start } as CSSProperties}
    >
      <div
        ref={leaving}
        className={styles.leave}
        onAnimationEnd={(event) => {
          if (isComingBack && event.target === event.currentTarget) onBack();
        }}
      >
        <div className={styles.enter}>
          <div ref={beltRef} className={`${styles.belt} ${motion.belt}`}>
            <div className={styles.copy}>
              <Skater />
              <Rope device={device} />
              {/* The old banners keep their drawing and only come loose. */}
              {[gone, line].map(
                (shown) =>
                  shown &&
                  shown !== flown && (
                    <div
                      key={shown.id}
                      className={shown === line ? undefined : styles.loose}
                      onAnimationEnd={(event) => {
                        if (event.target === event.currentTarget) setFlown(shown);
                      }}
                    >
                      <TowLine
                        device={device}
                        banners={shown.slide.banners}
                        now={now}
                        opensAt={shown.id > 0 ? shown.moment : undefined}
                        isLoose={shown !== line}
                      />
                    </div>
                  ),
              )}
            </div>
            <div className={`${styles.copy} ${styles.oneRoundBack}`}>
              <Skater isCopy />
            </div>
            <RoundAhead
              key={line.id}
              device={device}
              line={line}
              now={now}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

/** The picture ahead is needed this many seconds before the round is over. */
const EARLY = 1.5;

/**
 * The picture one round ahead. It is far off the screen until this round is almost over, and
 * before that its banners would lie over the ones in view, so it is not drawn until then.
 */
function RoundAhead({
  device,
  line,
  now,
}: Pick<RideProps, 'device' | 'line'> & { now: () => number }) {
  const since = line.moment;
  const [moment, setMoment] = useState<number>();

  useEffect(() => {
    const { seconds, start } = RIDE[device];
    const end = Math.ceil((since + start) / seconds) * seconds - start - EARLY;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const ridden = now();
      // The ride stands still while the app is away, and does not run at all with less motion.
      if (end - ridden > 0.02) wait(end - ridden);
      else setMoment(ridden);
    };
    // Never asks for the moment right away: that would make the browser lay out the new slide twice.
    const wait = (time: number) => {
      timer = setTimeout(check, Math.max(time, 0) * 1000);
    };
    wait(end - since);
    return () => clearTimeout(timer);
  }, [device, now, since]);

  if (moment === undefined) return null;
  return (
    <div className={`${styles.copy} ${styles.oneRoundAhead}`} aria-hidden="true">
      {device === 'desktop' && <Skater isCopy />}
      <Rope device={device} moment={moment} />
      <TowLine device={device} banners={line.slide.banners} now={now} isCopy />
    </div>
  );
}
