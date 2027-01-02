import type { AnchorHTMLAttributes } from 'react';
import s from '../carousel.module.css';
import type { Arrow, Label, Look } from './look';

/** The drawing of one key. All numbers are in the coordinates of the keyboard. */
export type KeyShape = {
  /** px from the middle of the screen */
  left: number;
  /** x, y, width, height */
  box: number[];
  /** the row of the keyboard, for its colours */
  row: number;
  /** the gradient of the side that shows below the top */
  wall: { cy: number; r: number; from: string };
  shade: string;
  side: string;
  /** line widths of `shade` and `side` */
  widths: number[];
  blur: number;
  face: string;
  glow: string;
};

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'className'> & {
  look: Look;
  name: keyof Look['keys'];
  /** dark: the main key, and the dot of the screen a person is on. The others are gold and white. */
  dark?: boolean;
  label?: { words: Label[]; arrow?: Arrow };
};

const at = ({ x, y, turn }: { x: number; y: number; turn: number }) => ({ left: `${x}px`, top: `${y}px`, rotate: `${turn}deg` });

/** A key that is a link. Only its top moves, so the area a person can press stays where it is. */
export function Key({ look: { id, cx, keys }, name, dark = false, label, ...link }: Props) {
  const { left, box, row, wall, shade, side, widths, blur, face, glow } = keys[name];
  const [, y, width, height] = box;
  const main = name === 'main';
  const wallId = `${id}${name}W`;
  const shadow = main ? 0.42 : 0.3;
  return (
    <a
      data-no-route-transition="true"
      className={`${s.key} ${main ? s.main : ''} ${name.startsWith('dot') ? s.step : ''}`}
      style={{ left: `calc(50% + ${left}px)`, top: `${y}px`, width: `${width}px`, height: `${height}px` }}
      {...link}
    >
      <svg aria-hidden="true" viewBox={box.join(' ')}>
        <defs>
          <radialGradient id={wallId} gradientUnits="userSpaceOnUse" cx={cx} cy={wall.cy} r={wall.r}>
            <stop offset={wall.from} stopColor={dark ? '#1d1d1f' : '#b8894d'} />
            <stop offset="1" stopColor={dark ? '#1d1d1f' : '#9a6f33'} />
          </radialGradient>
        </defs>
        <path d={shade} fill="#3f2610" fillOpacity={shadow} stroke="#3f2610" strokeOpacity={shadow} strokeWidth={widths[0]} strokeLinejoin="round" style={{ filter: `blur(${blur}px)` }} />
        <path d={side} fill={`url(#${wallId})`} stroke={`url(#${wallId})`} strokeWidth={widths[1]} strokeLinejoin="round" />
      </svg>
      <span className={s.cap}>
        <svg aria-hidden="true" viewBox={box.join(' ')}>
          <path className={s.capface} d={face} fill={`url(#${id}${row}${dark ? 'm' : 's'}F)`} stroke={`url(#${id}${row}E)`} strokeWidth={row === 1 ? 1.4 : 1} strokeOpacity={dark ? 0.6 : 1} />
          <path d={glow} fill={`url(#${id}${row}${dark ? 'De' : 'Di'})`} />
        </svg>
        {label && (
          <span className={s.label}>
            {label.words.map((word, i) => (
              <span key={word.text}>
                {i > 0 && ' '}
                <b style={at(word)}>{word.text}</b>
              </span>
            ))}
            {label.arrow && (
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ ...at(label.arrow), width: `${label.arrow.size}px`, height: `${label.arrow.size}px` }}>
                <path d="M4 12h15M13 5l7 7-7 7" />
              </svg>
            )}
          </span>
        )}
      </span>
    </a>
  );
}
