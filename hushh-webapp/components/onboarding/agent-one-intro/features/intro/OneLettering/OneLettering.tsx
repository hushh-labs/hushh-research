import { useId } from 'react';
import type { Device } from '../../../device';
import { COLOR } from '../../../theme/colors';
import { CENTERS, CIRCLES, DIAGONALS, HATCH, JOINTS, levelLines, UPRIGHTS } from './drafting';
import { LETTER, WORD_FILL, WORD_OUTLINE } from './letterforms';
import styles from './OneLettering.module.css';

/** How far the level lines run past the word, and where they start to fade. */
const LEVELS: Record<Device, { from: number; to: number; fade: number }> = {
  phone: { from: -48, to: 269, fade: 0.17 },
  desktop: { from: -150, to: 371, fade: 0.3 },
};

/** "One", drawn like an architect's sheet: hatched letters on construction lines. */
export function OneLettering({ device }: { device: Device }) {
  const id = useId();
  const url = (name: string) => `url(#${id}${name})`;
  const { from, to, fade } = LEVELS[device];
  const line = COLOR.plumLine;

  return (
    <svg className={styles.lettering} viewBox="0 0 221.001 90.8301" role="img" aria-label="One">
      <defs>
        <linearGradient id={`${id}level`} x1={from} y1="0" x2={to} y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={line} stopOpacity="0" />
          <stop offset={fade} stopColor={line} stopOpacity="0.85" />
          <stop offset={1 - fade} stopColor={line} stopOpacity="0.85" />
          <stop offset="1" stopColor={line} stopOpacity="0" />
        </linearGradient>
        <linearGradient id={`${id}upright`} x1="0" y1="-20" x2="0" y2="103" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={line} stopOpacity="0" />
          <stop offset="0.18" stopColor={line} stopOpacity="0.85" />
          <stop offset="0.86" stopColor={line} stopOpacity="0.85" />
          <stop offset="1" stopColor={line} stopOpacity="0.2" />
        </linearGradient>
        <linearGradient id={`${id}ink`} x1="110" y1="0" x2="110" y2="91" gradientUnits="userSpaceOnUse">
          <stop stopColor={COLOR.plumDeep} />
          <stop offset=".45" stopColor={COLOR.plum} />
          <stop offset="1" stopColor={COLOR.plum} />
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

      <path className={styles.levels} pathLength={1} d={levelLines(from, to)} stroke={url('level')} strokeWidth="0.65" />
      <path className={styles.uprights} pathLength={1} d={UPRIGHTS} stroke={url('upright')} strokeWidth="0.65" />

      <path d={WORD_FILL} fill={line} fillRule="evenodd" />
      <g className={styles.ink} stroke={url('ink')} strokeWidth="1.2">
        <g clipPath={url('O')}>
          <path d={HATCH.O} />
        </g>
        <g clipPath={url('n')}>
          <path d={HATCH.n} />
        </g>
        <g clipPath={url('e')}>
          <path d={HATCH.e} />
        </g>
      </g>

      <path className={styles.construction} pathLength={1} d={DIAGONALS} stroke={line} strokeWidth="0.75" strokeOpacity=".9" />
      <path className={styles.construction} pathLength={1} d={CIRCLES} stroke={line} strokeWidth="0.75" />
      <path
        className={styles.outline}
        pathLength={1}
        d={WORD_OUTLINE}
        stroke={url('ink')}
        strokeWidth="1.4"
        strokeLinejoin="round"
      />

      <g className={styles.ink} fill={line}>
        {CENTERS.map(({ x, y, r }) => (
          <circle key={x} cx={x} cy={y} r={r} />
        ))}
      </g>
      <g className={styles.ink} fill={COLOR.lightText} stroke={line} strokeWidth=".6">
        {JOINTS.map(({ x, y }) => (
          <circle key={`${x},${y}`} cx={x} cy={y} r="1.15" />
        ))}
      </g>
    </svg>
  );
}
