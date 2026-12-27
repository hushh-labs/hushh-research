import { Fragment, useId, type RefObject } from 'react';
import type { HeadlineText } from '../../content';
import type { Device } from '../../device';
import { COLOR } from '../../theme/colors';
import { GUIDES, type Guides } from './guides';
import styles from './Headline.module.css';

/** Which screen the headline stands on. The two differ in height above the text and in white. */
export type HeadlineVariant = 'intro' | 'slide';

interface HeadlineProps extends HeadlineText {
  id: string;
  device: Device;
  variant: HeadlineVariant;
  headingRef?: RefObject<HTMLHeadingElement | null> | undefined;
  activeSlideHeading?: boolean | undefined;
}

/** A headline drawn like an architect's sheet: hatched letters, thin lines, one marked word. */
export function Headline({ id, lines, wide, device, variant, headingRef, activeSlideHeading }: HeadlineProps) {
  const set = GUIDES[id];
  const shown = device === 'desktop' && wide ? [wide] : lines;
  const words = lines
    .flat()
    .map((part) => (typeof part === 'string' ? part : part.mark))
    .join(' ');

  return (
    <h1
      ref={headingRef}
      tabIndex={-1}
      className={styles.headline}
      data-variant={variant}
      data-intro-v2-active-heading={activeSlideHeading ? 'true' : undefined}
    >
      {set?.words === words && (
        <DrawingLines guides={set[device]} device={device} variant={variant} />
      )}
      {shown.map((parts, line) => (
        <Fragment key={line}>
          {line > 0 && device === 'desktop' && ' '}
          {parts.map((part, index) => (
            <Part key={index} isFirst={index === 0} isOnNewLine={index === 0 && line > 0}>
              {part}
            </Part>
          ))}
          {line < shown.length - 1 && device === 'phone' && <br />}
        </Fragment>
      ))}
    </h1>
  );
}

interface PartProps {
  children: HeadlineText['lines'][number][number];
  isFirst: boolean;
  isOnNewLine: boolean;
}

function Part({ children: part, isFirst, isOnNewLine }: PartProps) {
  const space = isFirst ? '' : ' ';
  if (typeof part === 'string') {
    return (
      <>
        {space}
        <span className={styles.drawn}>{part}</span>
      </>
    );
  }
  return (
    <>
      {space}
      <span className={`${styles.mark} ${isOnNewLine ? styles.markFirst : ''}`}>
        {part.mark}
        <span className={`${styles.handle} ${styles.topLeft}`} />
        <span className={`${styles.handle} ${styles.topRight}`} />
        <span className={`${styles.handle} ${styles.bottomLeft}`} />
        <span className={`${styles.handle} ${styles.bottomRight}`} />
      </span>
    </>
  );
}

/** The sheet the lines are drawn on: its box, and how far the level lines reach. */
const SHEET: Record<HeadlineVariant, Record<Device, { viewBox: string; reach: number }>> = {
  intro: {
    phone: { viewBox: '0 0 390 86', reach: 0 },
    desktop: { viewBox: '-380 0 760 49', reach: 360 },
  },
  slide: {
    phone: { viewBox: '-195 0 390 92', reach: 165 },
    desktop: { viewBox: '-380 0 760 54', reach: 360 },
  },
};

function DrawingLines({
  guides,
  device,
  variant,
}: {
  guides: Guides;
  device: Device;
  variant: HeadlineVariant;
}) {
  const fade = useId();
  const { viewBox, reach } = SHEET[variant][device];
  const line = COLOR.plumLine;

  return (
    <svg className={styles.sheet} viewBox={viewBox} aria-hidden="true">
      {reach > 0 && (
        <defs>
          <linearGradient id={fade} x1={-reach} y1="0" x2={reach} y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor={line} stopOpacity="0" />
            <stop offset=".2" stopColor={line} stopOpacity=".6" />
            <stop offset=".8" stopColor={line} stopOpacity=".6" />
            <stop offset="1" stopColor={line} stopOpacity="0" />
          </linearGradient>
        </defs>
      )}
      <path
        className={styles.levels}
        pathLength={1}
        d={guides.levels}
        fill="none"
        stroke={reach > 0 ? `url(#${fade})` : line}
        strokeWidth=".6"
        strokeOpacity={reach > 0 ? undefined : '.6'}
      />
      <path
        className={styles.uprights}
        pathLength={1}
        d={guides.uprights}
        fill="none"
        stroke={line}
        strokeWidth=".6"
        strokeOpacity=".7"
      />
      <path
        className={styles.construction}
        pathLength={1}
        d={guides.construction}
        fill="none"
        stroke={COLOR.edge}
        strokeWidth=".65"
        strokeOpacity=".9"
      />
      <g className={styles.corners} stroke={line} strokeWidth=".6">
        {guides.corners.map(([x, y]) => (
          <circle key={`${x},${y}`} cx={x} cy={y} r="1" />
        ))}
      </g>
    </svg>
  );
}
