import { useLayoutEffect, useRef } from 'react';
import s from './onboarding.module.css';
import { cx } from './cx';
import OneSign from '../art/OneSign';

const hair = { fill: 'none', stroke: '#8c6a2b' };

/** The ruled lines behind the word. The phone and the desktop have their own drawing, the styles show one of them. */
const Level = ({ on, half, height, lines, width }: { on: 'onPhone' | 'onDesktop'; half: number; height: number; lines: string; width: number }) => (
  <svg className={cx(s.level, s[on])} viewBox={`${-half} 0 ${half * 2} ${height}`}>
    <defs>
      <linearGradient id={`one-level-${on}`} x1={on === 'onPhone' ? -176 : -360} y1="0" x2={on === 'onPhone' ? 176 : 360} y2="0" gradientUnits="userSpaceOnUse">
        <stop offset="0" stopColor="#8c6a2b" stopOpacity="0" />
        <stop offset=".22" stopColor="#8c6a2b" stopOpacity=".7" />
        <stop offset=".78" stopColor="#8c6a2b" stopOpacity=".7" />
        <stop offset="1" stopColor="#8c6a2b" stopOpacity="0" />
      </linearGradient>
    </defs>
    <path d={lines} fill="none" stroke={`url(#one-level-${on})`} strokeWidth={width} />
  </svg>
);

const ringOnPhone = (
  <svg className={cx(s.ring, s.onPhone)} viewBox="-33.9 -33.9 67.8 67.8">
    <path d="M-21.02 -21.02L21.02 21.02M-21.02 21.02L21.02 -21.02M-20 -28.93V28.93M20 -28.93V28.93" {...hair} strokeWidth="0.65" strokeOpacity=".75" />
    <circle r="22.6" {...hair} strokeWidth="0.65" />
    <g fill="#fff8ee" stroke="#8c6a2b" strokeWidth="0.59">
      <circle cx="-20" cy="-20" r="1.15" /><circle cx="-20" cy="20" r="1.15" /><circle cx="20" cy="-20" r="1.15" /><circle cx="20" cy="20" r="1.15" />
    </g>
  </svg>
);
const ringOnDesktop = (
  <svg className={cx(s.ring, s.onDesktop)} viewBox="-47.17 -47.17 94.33 94.33">
    <path d="M-29.24 -29.24L29.24 29.24M-29.24 29.24L29.24 -29.24M-27.83 -40.25V40.25M27.83 -40.25V40.25" {...hair} strokeWidth="0.75" strokeOpacity=".75" />
    <circle r="31.44" {...hair} strokeWidth="0.75" />
    <g fill="#fff8ee" stroke="#8c6a2b" strokeWidth="0.67">
      <circle cx="-27.83" cy="-27.83" r="1.6" /><circle cx="-27.83" cy="27.83" r="1.6" /><circle cx="27.83" cy="-27.83" r="1.6" /><circle cx="27.83" cy="27.83" r="1.6" />
    </g>
  </svg>
);

export type HeadlineProps = {
  /** The small line, for example "Enter your". */
  first: string;
  /** The large word. Its first letter o becomes the gold face. */
  word: string;
  titleLabel?: string;
  /** The face rolls in from the left. Only Login does this. */
  rolls?: boolean;
};

export function Headline({ first, word, rolls, titleLabel }: HeadlineProps) {
  const at = word.search(/o/i);
  const before = word.slice(0, at);
  const after = word.slice(at + 1);
  const title = useRef<HTMLHeadingElement>(null);
  const plate = useRef<HTMLSpanElement>(null);

  // A word that is wider than the screen, such as a long name, gets smaller until it fits. At the sizes of the design nothing changes.
  useLayoutEffect(() => {
    const heading = title.current;
    const text = plate.current;
    if (!heading || !text) return;
    const fit = () => {
      const k = heading.clientWidth / Math.max(1, text.offsetWidth);
      const scale = k < 1 ? k.toFixed(3) : '';
      if (text.style.scale !== scale) text.style.scale = scale;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(fit);
    watch.observe(heading);
    watch.observe(text);
    return () => watch.disconnect();
  }, []);

  return (
    <h1 className={s.title} aria-label={titleLabel ?? `${first} ${word}`} ref={title}>
      <span className={cx(s.draft, s.first)} aria-hidden="true">{first}</span>
      <span className={s.word} aria-hidden="true">
        <Level on="onPhone" half={195} height={56.12} lines="M-176 12.5H176M-176 21.84H176M-176 47H176" width={0.65} />
        <Level on="onDesktop" half={380} height={78.08} lines="M-360 17H360M-360 30H360M-360 65H360" width={0.75} />
        <span className={s.plate} ref={plate}>
          {before && <span className={cx(s.plumb, s.left)} />}
          <span className={cx(s.plumb, s.right)} />
          {before && <span className={s.draft}>{before}</span>}
          <span className={s.o}>
            {ringOnPhone}
            {ringOnDesktop}
            <span className={cx(s.face3d, rolls && s.rolls)}><svg className={s.hush} viewBox="186 139 646 694" fill="none" aria-hidden="true"><OneSign /></svg></span>
          </span>
          <span className={s.draft}>{after}</span>
        </span>
      </span>
    </h1>
  );
}
