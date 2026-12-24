import { useId } from 'react';
import type { IntroLayout } from '../layout';
import {
  CENTERS,
  CIRCLES,
  DIAGONALS,
  HATCH,
  JOINTS,
  levelLines,
  UPRIGHTS,
} from './drafting';
import { LETTER, WORD_OUTLINE } from './letterforms';
import styles from './OneLettering.module.css';

/** How far the level lines run past the word, and where they start to fade. */
const LEVELS: Record<IntroLayout, { from: number; to: number; fade: number }> = {
  phone: { from: -48, to: 269, fade: 0.17 },
  desktop: { from: -150, to: 371, fade: 0.3 },
};

/** "One", drawn like an architect's sheet: hatched letters on construction lines. */
export function OneLettering({ layout }: { layout: IntroLayout }) {
  const id = useId();
  const ref = (name: string) => `url(#${id}${name})`;
  const { from, to, fade } = LEVELS[layout];

  return (
    <svg className={styles.lettering} viewBox="0 0 221.001 90.8301" role="img" aria-label="One">
      <defs>
        <linearGradient id={`${id}ink`} x1="0" y1="0" x2="0" y2="91" gradientUnits="userSpaceOnUse">
          <stop className={styles.inkTop} />
          <stop className={styles.inkBottom} offset="0.45" />
        </linearGradient>
        <linearGradient id={`${id}level`} x1={from} x2={to} gradientUnits="userSpaceOnUse">
          <stop className={styles.line} stopOpacity={0} />
          <stop className={styles.line} offset={fade} stopOpacity={0.85} />
          <stop className={styles.line} offset={1 - fade} stopOpacity={0.85} />
          <stop className={styles.line} offset="1" stopOpacity={0} />
        </linearGradient>
        <linearGradient
          id={`${id}upright`}
          x1="0"
          y1="-20"
          x2="0"
          y2="103"
          gradientUnits="userSpaceOnUse"
        >
          <stop className={styles.line} stopOpacity={0} />
          <stop className={styles.line} offset="0.18" stopOpacity={0.85} />
          <stop className={styles.line} offset="0.86" stopOpacity={0.85} />
          <stop className={styles.line} offset="1" stopOpacity={0.2} />
        </linearGradient>
        <clipPath id={`${id}O`}>
          <path d={LETTER.O + LETTER.OCounter} clipRule="evenodd" />
        </clipPath>
        <clipPath id={`${id}n`}>
          <path d={LETTER.n} />
        </clipPath>
        <clipPath id={`${id}e`}>
          <path d={LETTER.e + LETTER.eCounter} clipRule="evenodd" />
        </clipPath>
      </defs>

      <g className={styles.guides}>
        <path className={styles.pen} pathLength={1} d={levelLines(from, to)} stroke={ref('level')} />
        <path className={styles.pen} pathLength={1} d={UPRIGHTS} stroke={ref('upright')} />
      </g>

      <path className={styles.fill} d={WORD_OUTLINE} />
      <g className={styles.hatch} stroke={ref('ink')}>
        <path d={HATCH.O} clipPath={ref('O')} />
        <path d={HATCH.n} clipPath={ref('n')} />
        <path d={HATCH.e} clipPath={ref('e')} />
      </g>

      <g className={styles.construction}>
        <path className={styles.pen} pathLength={1} d={DIAGONALS} strokeOpacity={0.9} />
        <path className={styles.pen} pathLength={1} d={CIRCLES} />
      </g>
      <path
        className={`${styles.pen} ${styles.outline}`}
        pathLength={1}
        d={WORD_OUTLINE}
        stroke={ref('ink')}
      />

      <g className={styles.centers}>
        {CENTERS.map(({ x, y, r }) => (
          <circle key={x} cx={x} cy={y} r={r} />
        ))}
      </g>
      <g className={styles.joints}>
        {JOINTS.map(({ x, y }) => (
          <circle key={`${x},${y}`} cx={x} cy={y} r={1.15} />
        ))}
      </g>
    </svg>
  );
}
