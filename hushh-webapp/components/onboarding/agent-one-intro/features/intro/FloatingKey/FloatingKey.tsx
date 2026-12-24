import { useId, type ReactNode } from 'react';
import type { Device } from '../../../device';
import { COLOR, KEY, PETAL } from '../../../theme/colors';
import styles from './FloatingKey.module.css';

/** The key, drawn at its real size. Its middle line is at x = 0, its upper edge at y = 0. */
const SHAPE = {
  phone: {
    viewBox: '-117 -4 234 58',
    footShadow:
      'M-104.4 22L-103 39Q-102 51 -91 51H91Q102 51 103 39L104.4 22Z',
    foot: 'M-104.4 22L-103 36Q-102 48 -91 48H91Q102 48 103 36L104.4 22Z',
    face: 'M-81 0H81Q92 0 95 10L105 19Q107 28 96 28H-96Q-107 28 -105 19L-95 10Q-92 0 -81 0Z',
    dish: 'M-77 4.5H77Q86 4.5 88 11L94 17Q95 22 85 22H-85Q-95 22 -94 17L-88 11Q-86 4.5 -77 4.5Z',
    highlight: 'M-95 28.9H95',
    feet: [
      { cx: -37, cy: 19.3, rx: 27.4, ry: 4.8 },
      { cx: 37, cy: 17.9, rx: 27.4, ry: 4.8 },
    ],
  },
  desktop: {
    viewBox: '-150 -4 300 70',
    footShadow:
      'M-137.4 30L-136 51Q-135 63 -124 63H124Q135 63 136 51L137.4 30Z',
    foot: 'M-137.4 30L-136 48Q-135 60 -124 60H124Q135 60 136 48L137.4 30Z',
    face: 'M-114 0H114Q125 0 128 10L138 27Q140 36 129 36H-129Q-140 36 -138 27L-128 10Q-125 0 -114 0Z',
    dish: 'M-110 4.5H110Q119 4.5 121 11L127 25Q128 30 118 30H-118Q-128 30 -127 25L-121 11Q-119 4.5 -110 4.5Z',
    highlight: 'M-128 36.9H128',
    feet: [
      { cx: -47.5, cy: 24.8, rx: 35.3, ry: 6.1 },
      { cx: 47.5, cy: 23, rx: 35.3, ry: 6.1 },
    ],
  },
} as const satisfies Record<Device, object>;

/** One key that floats and tilts a little, with the mascot standing on it. */
export function FloatingKey({ device, children }: { device: Device; children: ReactNode }) {
  const id = useId();
  const { viewBox, footShadow, foot, face, dish, highlight, feet } = SHAPE[device];
  const url = (name: string) => `url(#${id}${name})`;

  return (
    <div className={styles.place}>
      <div className={styles.shadow} aria-hidden="true" />
      <div className={styles.float}>
        <div className={styles.key}>
          <svg viewBox={viewBox} aria-hidden="true">
            <defs>
              <linearGradient id={`${id}face`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={PETAL.top} />
                <stop offset="0.55" stopColor={PETAL.mid} />
                <stop offset="1" stopColor={PETAL.low} />
              </linearGradient>
              <linearGradient id={`${id}side`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={PETAL.sideTop} />
                <stop offset="0.75" stopColor={PETAL.sideMid} />
                <stop offset="1" stopColor={PETAL.sideLow} />
              </linearGradient>
              <linearGradient id={`${id}dish`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={KEY.shadow} stopOpacity="0.13" />
                <stop offset="0.5" stopColor={KEY.shadow} stopOpacity="0.03" />
                <stop offset="1" stopColor={COLOR.white} stopOpacity="0.5" />
              </linearGradient>
              <linearGradient id={`${id}edge`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={COLOR.white} stopOpacity="0.95" />
                <stop offset="1" stopColor={COLOR.white} stopOpacity="0.35" />
              </linearGradient>
            </defs>
            <path d={footShadow} fill={PETAL.foot} />
            <path d={foot} fill={url('side')} />
            <path d={face} fill={url('face')} stroke={url('edge')} strokeWidth="1.4" />
            <path d={dish} fill={url('dish')} />
            <path
              d={highlight}
              fill="none"
              stroke={COLOR.white}
              strokeWidth="1.4"
              strokeOpacity=".8"
              strokeLinecap="round"
            />
            <g className={styles.feet} fill={KEY.rimShade} fillOpacity=".34">
              {feet.map((foot) => (
                <ellipse key={foot.cx} {...foot} />
              ))}
            </g>
          </svg>
        </div>
        {children}
      </div>
    </div>
  );
}
