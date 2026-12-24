import { Fragment, useId, type RefObject } from 'react';
import type { IntroLayout } from '../layout';
import { construction, HEADLINE_GUIDES, levels, top, uprights } from './guides';
import styles from './Headline.module.css';

interface HeadlineProps {
  layout: IntroLayout;
  before: string;
  /** The one word that sits in the solid plum box. */
  keyWord: string;
  /** Rest of the sentence. Each part is a line on a phone; all one line on desktop. */
  after: readonly string[];
  headingRef?: RefObject<HTMLHeadingElement | null>;
}

export function Headline({ layout, before, keyWord, after, headingRef }: HeadlineProps) {
  const parts = layout === 'phone' ? after : [after.join(' ')];

  return (
    <h1 ref={headingRef} tabIndex={-1} className={styles.headline}>
      <HeadlineGuides layout={layout} />
      <span className={styles.drawn}>{before}</span> <KeyWord>{keyWord}</KeyWord>{' '}
      {parts.map((part, index) => (
        <Fragment key={part}>
          {index > 0 && <br />}
          <span className={styles.drawn}>{part}</span>
          {index < parts.length - 1 && ' '}
        </Fragment>
      ))}
    </h1>
  );
}

function KeyWord({ children }: { children: string }) {
  return (
    <span className={styles.keyWord}>
      {children}
      <span className={styles.handles} aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

function HeadlineGuides({ layout }: { layout: IntroLayout }) {
  const fadeId = useId();
  const { reach, fade, lines } = HEADLINE_GUIDES[layout];
  const dots = lines.flatMap((guide) =>
    [guide.edges[0], guide.edges.at(-1)].flatMap((x) =>
      [guide.baseline, top(guide)].map((y) => ({ x, y })),
    ),
  );

  return (
    <svg className={styles.guides} aria-hidden="true">
      <defs>
        <linearGradient id={fadeId} x1={-reach} x2={reach} gradientUnits="userSpaceOnUse">
          <stop className={styles.line} stopOpacity={0} />
          <stop className={styles.line} offset={fade} stopOpacity={0.6} />
          <stop className={styles.line} offset={1 - fade} stopOpacity={0.6} />
          <stop className={styles.line} offset="1" stopOpacity={0} />
        </linearGradient>
      </defs>
      <path
        className={styles.levels}
        pathLength={1}
        d={lines.map((guide) => levels(guide, reach)).join('')}
        stroke={`url(#${fadeId})`}
      />
      <path className={styles.uprights} pathLength={1} d={lines.map(uprights).join('')} />
      <path className={styles.construction} pathLength={1} d={lines.map(construction).join('')} />
      <g className={styles.dots}>
        {dots.map(({ x, y }) => (
          <circle key={`${x},${y}`} cx={x} cy={y} r={1} />
        ))}
      </g>
    </svg>
  );
}
