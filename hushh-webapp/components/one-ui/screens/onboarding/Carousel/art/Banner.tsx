import type { ReactNode, SVGProps } from 'react';
import { Icon, type IconName } from './Icons';

/** How a banner is drawn. Everything is in px, along the line of the banner. One wave is 176 px long. */
export type BannerShape = {
  tone: keyof typeof TONES;
  /** where the banner hangs, as an SVG transform */
  at: string;
  /** x of the pole, and of the far end of the cloth */
  pole: number;
  end: number;
  /** the far end is cut in like a swallow's tail */
  forked?: boolean;
  /** the middle line of the cloth */
  wave: string;
  icon: IconName;
  iconX: number;
  /** the icon goes up and down and leans with the wave */
  bob: string;
  tilt: string;
  lines: { text: string; quote?: boolean; soft?: boolean; from: number; to: number }[];
};

const TONES = {
  oak: ['#925527', '#874e22', '#5d3417'],
  walnut: ['#643f21', '#503118', '#321e10'],
  ink: ['#353432', '#2b2a2a', '#1d1d1f'],
};

/** Every wave takes this long. All parts must use the same time, or the words slide off the cloth. */
export const WAVE = { dur: '2.3s', repeatCount: 'indefinite' } as const;
const Flow = ({ still }: { still: boolean }) => (still ? null : <animateTransform attributeName="transform" type="translate" from="0 0" to="-176 0" {...WAVE} />);

const first = (values: string) => values.slice(0, values.indexOf(';'));

/** A string or a rope that swings: `d` holds the steps of one wave. */
export const Swing = ({ d, ...line }: SVGProps<SVGPathElement> & { d: string }) => (
  <path d={first(d)} fill="none" {...line}>
    <animate attributeName="d" values={d} {...WAVE} />
  </path>
);

/** Goes up and down with the wave. */
export const Bob = ({ values, children }: { values: string; children: ReactNode }) => (
  <g transform={`translate(${first(values)})`}>
    <animateTransform attributeName="transform" type="translate" values={values} {...WAVE} />
    {children}
  </g>
);

/* A wave is M x y, then C x y x y x y … Both helpers only move it up or down. */
const points = (wave: string) => [...wave.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map(([, x, y]) => [x!, Number(y)] as const);
const path = (p: (readonly [string, number])[], dy: number) =>
  p.map(([x, y], i) => `${i === 0 ? 'M' : i % 3 === 1 ? 'C' : ' '}${x} ${(y + dy).toFixed(1)}`).join('');

const px = (n: number) => Math.round(n * 10) / 10;
const line = (wave: string, dy: number) => path(points(wave), dy);
const cloth = (wave: string) => `${line(wave, -27)}${path(points(wave).reverse(), 27).replace('M', 'L')}Z`;

/** The folds: one gradient for all banners of an <svg>. */
export const Folds = ({ id }: { id: string }) => (
  <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="176" y2="0" spreadMethod="repeat">
    <stop offset="0" stopColor="#1d1d1f" stopOpacity=".16" />
    <stop offset=".2" stopColor="#1d1d1f" stopOpacity=".03" />
    <stop offset=".42" stopColor="#fff8ee" stopOpacity=".11" />
    <stop offset=".62" stopColor="#fff8ee" stopOpacity=".02" />
    <stop offset=".85" stopColor="#1d1d1f" stopOpacity=".2" />
    <stop offset="1" stopColor="#1d1d1f" stopOpacity=".16" />
  </linearGradient>
);

type Props = BannerShape & {
  /** starts the SVG ids. It must be different for every banner on the page */
  id: string;
  folds: string;
  className?: string;
  /** a banner that falls off does not wave any more */
  still?: boolean;
};

/** A banner that waves: cloth, two seams, an icon, two lines of text and the pole. */
export function Banner({ id, folds, className, still = false, tone, at, pole, end, forked, wave, icon, iconX, bob, tilt, lines }: Props) {
  const [top, bottom, under] = TONES[tone];
  const url = (part: string) => `url(#${id}${part})`;
  const use = (part: string) => `#${id}${part}`;
  const hem = px(end + (forked ? 20 : 6)); // the seams stop short of the edge
  const flow = <Flow still={still} />;
  return (
    <>
      <defs>
        <path id={`${id}cloth`} d={cloth(wave)} />
        <path id={`${id}seam0`} d={line(wave, -21.5)} />
        <path id={`${id}seam1`} d={line(wave, 21.5)} />
        <path id={`${id}line0`} d={line(wave, -5)} />
        <path id={`${id}line1`} d={line(wave, 15)} />
        <path id={`${id}middle`} d={wave} />
        <linearGradient id={`${id}colour`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={top} />
          <stop offset=".75" stopColor={bottom} />
        </linearGradient>
        <clipPath id={`${id}cut`}>
          <path d={`M${pole} -43V43H${end}${forked ? `L${px(end + 15)} 0L${end} -43` : 'V-43'}Z`} />
        </clipPath>
        <clipPath id={`${id}hem`}>
          <rect x={hem} y="-43" width={px(pole - 9 - hem)} height="86" />
        </clipPath>
        <clipPath id={`${id}pole`}>
          <rect x={px(pole - 3.4)} y="-43" width="4.4" height="86" />
        </clipPath>
        <clipPath id={`${id}shine`}>
          <rect x={px(pole - 2.4)} y="-43" width="1.1" height="86" />
        </clipPath>
      </defs>
      <g transform={at}>
        <g className={className} style={{ transformOrigin: `${pole}px 0px` }} data-cloth>
          <g clipPath={url('cut')}>
            <g>
              {flow}
              <use href={use('cloth')} y="3.4" fill={under} />
              <use href={use('cloth')} fill={url('colour')} />
              <use href={use('cloth')} fill={`url(#${folds})`} />
            </g>
          </g>
          <g clipPath={url('hem')}>
            <g fill="none" stroke="#fff8ee" strokeOpacity=".5" strokeWidth="1.1" strokeLinecap="round" strokeDasharray="4.505 3.540">
              {!still && <animate attributeName="stroke-dashoffset" from="0" to="-176.99" {...WAVE} />}
              <g>
                {flow}
                <use href={use('seam0')} />
                <use href={use('seam1')} />
              </g>
            </g>
          </g>
          <g transform={`translate(${iconX} 0)`}>
            {still ? (
              <g transform={`translate(0 ${px(Number(first(bob).split(' ')[1]))})`}>
                <Icon name={icon} />
              </g>
            ) : (
              <Bob values={bob}>
                <g transform={`rotate(${first(tilt)})`}>
                  <animateTransform attributeName="transform" type="rotate" values={tilt} {...WAVE} />
                  <Icon name={icon} />
                </g>
              </Bob>
            )}
          </g>
          {lines.map(({ text, quote, soft, from, to }, i) => (
            <g key={text}>
              {flow}
              <text fontSize="14" letterSpacing="-.14" fill="#fff8ee" fontWeight={soft ? 400 : 600} fillOpacity={soft ? 0.92 : 1}>
                <textPath href={use(`line${i}`)} startOffset={from}>
                  {text}
                  {quote && <tspan dx="-2.6">”</tspan>}
                  {!still && <animate attributeName="startOffset" from={from} to={to} {...WAVE} />}
                </textPath>
              </text>
            </g>
          ))}
          {(['pole', 'shine'] as const).map((part) => (
            <g key={part} clipPath={url(part)}>
              <g fill="none" strokeWidth={part === 'pole' ? 63 : 57}>
                {flow}
                <use href={use('middle')} stroke={part === 'pole' ? '#1d1d1f' : '#d4a574'} />
              </g>
            </g>
          ))}
        </g>
      </g>
    </>
  );
}
