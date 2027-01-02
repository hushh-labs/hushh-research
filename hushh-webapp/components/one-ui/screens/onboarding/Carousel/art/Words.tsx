import s from '../carousel.module.css';
import { words, type Step } from '../steps';
import type { Look } from './look';

/** The pencil lines behind a headline. They are measured to its words. */
export type Grid = { columns: string; circles: string; dots: [number, number][] };

/** The headline and the sentence below it. Screen readers hear them when the screen changes. */
export function Words({ step, look }: { step: Step; look: Look }) {
  return (
    <div className={s.words} aria-live="polite">
      <Headline key={step} step={step} look={look} />
    </div>
  );
}

function Headline({ step, look: { id, pencil, headlines, oneLine } }: { step: Step; look: Look }) {
  const { lead, before, stamp, after, text } = words[step];
  const grid = headlines[step];
  return (
    <>
      <h1 aria-label={[lead, before, stamp, after].filter(Boolean).join(" ")}>
        <svg className={s.pencil} aria-hidden="true" viewBox={pencil.box}>
          <defs>
            <linearGradient id={`${id}headFade`} x1={-pencil.edge} y1="0" x2={pencil.edge} y2="0" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#8c6a2b" stopOpacity="0" />
              <stop offset=".2" stopColor="#8c6a2b" stopOpacity=".6" />
              <stop offset=".8" stopColor="#8c6a2b" stopOpacity=".6" />
              <stop offset="1" stopColor="#8c6a2b" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path className={s.pen} pathLength="1" d={pencil.rows} fill="none" stroke={`url(#${id}headFade)`} strokeWidth=".6" />
          <path className={`${s.pen} ${s.p2}`} pathLength="1" d={grid.columns} fill="none" stroke="#8c6a2b" strokeWidth=".6" strokeOpacity=".7" />
          <path className={`${s.pen} ${s.p3}`} pathLength="1" d={grid.circles} fill="none" stroke="#e0d9c9" strokeWidth=".65" strokeOpacity=".9" />
          <g className={s.hatch} fill="#fff8ee" stroke="#8c6a2b" strokeWidth=".6">
            {grid.dots.map(([cx, cy]) => (
              <circle key={`${cx} ${cy}`} cx={cx} cy={cy} r="1" />
            ))}
          </g>
        </svg>
        <span className={s.draft}>{lead}</span>
        {oneLine ? ' ' : <br />}
        {before && <span className={s.draft}>{before}</span>}
        {before && ' '}
        <span className={`${s.stamp} ${after ? s.stampFirst : ''}`}>
          {stamp}
          <i />
          <i />
          <i />
          <i />
        </span>
        {after && ' '}
        {after && <span className={s.draft}>{after}</span>}
      </h1>
      <div className={s.copy} role="paragraph">
        {oneLine ? (
          text.join(' ')
        ) : (
          <>
            {text[0]}
            <br />
            {text[1]}
          </>
        )}
      </div>
    </>
  );
}
