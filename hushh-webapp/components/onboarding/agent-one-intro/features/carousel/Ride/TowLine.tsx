import { useEffect, useId, useRef, type ReactNode } from 'react';
import { iconShape } from '../../../components/icons';
import type { BannerText } from '../../../content';
import type { Device } from '../../../device';
import { f1, whole } from '../../../lib/num';
import { useMediaQuery } from '../../../lib/useMediaQuery';
import { COLOR, RIDE as TOW, TONE } from '../../../theme/colors';
import { CLOTH, LINE, placeBanners, type PlacedBanner } from './measures';
import { eachStep, onTheWave, WAVE, WAVE_ARC, waveCurve, waveY } from './wave';
import styles from './Ride.module.css';

interface TowLineProps {
  banners: readonly BannerText[];
  device: Device;
  /** Only the first copy on the belt is read out. */
  isCopy?: boolean;
  /** Banners that came loose: no rope and no waves. They only fly away. */
  isLoose?: boolean;
}

const HALF = CLOTH / 2;
/** The windows a banner is seen through reach this far past the cloth, for the waves. */
const WINDOW = HALF + 16;
const LOOP = { dur: `${WAVE.seconds}s`, repeatCount: 'indefinite' } as const;

/** Moves whatever it stands in one wave to the left, again and again. */
const Flow = () => (
  <animateTransform
    attributeName="transform"
    type="translate"
    from="0 0"
    to={`${-WAVE.length} 0`}
    {...LOOP}
  />
);

/**
 * Three cloth banners on a rope, the way a small plane tows them. The cloth is one long wavy
 * ribbon; each banner is a window in it, so the wave runs through all three.
 */
export function TowLine({ banners, device, isCopy = false, isLoose = false }: TowLineProps) {
  const id = useId();
  const svg = useRef<SVGSVGElement>(null);
  const isCalm = useMediaQuery('(prefers-reduced-motion: reduce)');
  useEffect(() => {
    if (isCalm) svg.current?.pauseAnimations?.();
    else svg.current?.unpauseAnimations?.();
  }, [isCalm]);

  const { scale, art, row } = LINE[device];
  const placed = placeBanners(banners, device);
  const start = (placed.at(-1)?.back ?? 0) - 20;
  const end = (placed[0]?.front ?? 0) + 30 + WAVE.length;

  const left = whole(30 - start);
  const width = whole(left - 60 * art);
  const height = CLOTH + 140;
  const spoken = banners
    .map(({ first, second }) => `${first} ${second}`.replace(/[“”]/g, ''))
    .join(', ');

  return (
    <svg
      ref={svg}
      className={styles.towLine}
      viewBox={`${-left} ${-HALF - 40} ${width} ${height}`}
      style={{
        left: `${f1(-left * scale)}px`,
        top: `${f1(row - (HALF + 40) * scale)}px`,
        width: `${f1(width * scale)}px`,
        height: `${f1(height * scale)}px`,
      }}
      {...(isCopy || isLoose
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': `Banners: ${spoken}` })}
    >
      <defs>
        <Ribbon id={id} start={start} end={end} />
        {placed.map((banner, i) => (
          <BannerDefs key={i} id={`${id}${i}`} banner={banner} />
        ))}
      </defs>
      {!isLoose && <Rope id={id} device={device} placed={placed} />}
      {placed.map((banner, i) => (
        <Banner key={i} id={id} index={i} banner={banner} start={start} isLoose={isLoose} />
      ))}
    </svg>
  );
}

/** The cloth and every line on it, from end to end: stitches, text lines and middle line. */
function Ribbon({ id, start, end }: { id: string; start: number; end: number }) {
  const line = (offset: number) => {
    const { start: first, curve } = waveCurve(start, end, offset);
    return `M${first}${curve}`;
  };
  const lower = waveCurve(start, end, HALF, true);

  return (
    <>
      <path id={`${id}ribbon`} d={`${line(-HALF)}L${lower.start}${lower.curve}Z`} />
      <path id={`${id}stitchTop`} d={line(-HALF + 5.5)} />
      <path id={`${id}stitchLow`} d={line(HALF - 5.5)} />
      <path id={`${id}textFirst`} d={line(-5)} />
      <path id={`${id}textSecond`} d={line(15)} />
      <path id={`${id}middle`} d={line(0)} />
      {/* Light and shade of the folds. They move with the waves. */}
      <linearGradient
        id={`${id}folds`}
        gradientUnits="userSpaceOnUse"
        x1="0"
        y1="0"
        x2={WAVE.length}
        y2="0"
        spreadMethod="repeat"
      >
        <stop offset="0" stopColor={TOW.fold} stopOpacity=".16" />
        <stop offset=".2" stopColor={TOW.fold} stopOpacity=".03" />
        <stop offset=".42" stopColor={COLOR.lightText} stopOpacity=".11" />
        <stop offset=".62" stopColor={COLOR.lightText} stopOpacity=".02" />
        <stop offset=".85" stopColor={TOW.fold} stopOpacity=".2" />
        <stop offset="1" stopColor={TOW.fold} stopOpacity=".16" />
      </linearGradient>
    </>
  );
}

/** Color of one banner, and the windows its parts are seen through. */
function BannerDefs({ id, banner }: { id: string; banner: PlacedBanner }) {
  const { front, back, width, tone, isLast } = banner;
  const top = -WINDOW;
  const height = 2 * WINDOW;
  const outline =
    `M${f1(front)} ${top}V${WINDOW}H${f1(back)}` +
    (isLast ? `L${f1(back + 15)} 0L${f1(back)} ${top}Z` : `V${top}Z`);

  return (
    <>
      <linearGradient id={`${id}color`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor={TONE[tone].top} />
        <stop offset=".75" stopColor={TONE[tone].face} />
      </linearGradient>
      <clipPath id={`${id}cloth`}>
        <path d={outline} />
      </clipPath>
      <clipPath id={`${id}stitches`}>
        <rect
          x={f1(back + (isLast ? 20 : 6))}
          y={top}
          width={f1(width - (isLast ? 29 : 15))}
          height={height}
        />
      </clipPath>
      <clipPath id={`${id}rod`}>
        <rect x={f1(front - 3.4)} y={top} width="4.4" height={height} />
      </clipPath>
      <clipPath id={`${id}rodShine`}>
        <rect x={f1(front - 2.4)} y={top} width="1.1" height={height} />
      </clipPath>
    </>
  );
}

interface BannerProps {
  id: string;
  index: number;
  banner: PlacedBanner;
  start: number;
  isLoose: boolean;
}

function Banner({ id, index, banner, start, isLoose }: BannerProps) {
  const { front, back, lead, isLast, isQuote = false, tone } = banner;
  const flow = !isLoose && <Flow />;
  const href = (name: string) => `#${id}${name}`;
  const window = (name: string) => `url(#${id}${index}${name})`;
  const left = back + (isLast ? 26 : 14);
  const stitch = WAVE_ARC / 22;

  const line = (text: string, x: number, on: string, weight: number, opacity: number) => {
    const from = (WAVE_ARC / WAVE.length) * (x - start);
    // The closing quote mark hangs a little loose on a curved line; this pulls it in.
    const quote = text.endsWith('”');
    return (
      <g>
        {flow}
        <text
          fontSize="14"
          fontWeight={weight}
          letterSpacing="-.14"
          fill={COLOR.lightText}
          fillOpacity={opacity}
        >
          <textPath href={href(on)} startOffset={from.toFixed(2)}>
            {quote ? text.slice(0, -1) : text}
            {quote && <tspan dx="-2.6">”</tspan>}
            {!isLoose && (
              <animate
                attributeName="startOffset"
                from={from.toFixed(2)}
                to={(from + WAVE_ARC).toFixed(2)}
                {...LOOP}
              />
            )}
          </textPath>
        </text>
      </g>
    );
  };

  return (
    <g
      className={isLoose ? undefined : styles.cloth}
      data-order={index}
      style={{ transformOrigin: `${f1(front)}px 0px` }}
    >
      <g clipPath={window('cloth')}>
        <g>
          {flow}
          <use href={href('ribbon')} y="3.4" fill={TONE[tone].side} />
          <use href={href('ribbon')} fill={window('color')} />
          <use href={href('ribbon')} fill={`url(${href('folds')})`} />
        </g>
      </g>
      <g clipPath={window('stitches')}>
        <g
          fill="none"
          stroke={COLOR.lightText}
          strokeOpacity=".5"
          strokeWidth="1.1"
          strokeLinecap="round"
          strokeDasharray={`${(stitch * 0.56).toFixed(3)} ${(stitch * 0.44).toFixed(3)}`}
        >
          {!isLoose && (
            <animate
              attributeName="stroke-dashoffset"
              from="0"
              to={(-WAVE_ARC).toFixed(2)}
              {...LOOP}
            />
          )}
          <g>
            {flow}
            <use href={href('stitchTop')} />
            <use href={href('stitchLow')} />
          </g>
        </g>
      </g>
      {isLoose ? (
        <g transform={`translate(${f1(left)} ${waveY(left).toFixed(1)})`}>
          <BannerIcon banner={banner} />
        </g>
      ) : (
        <OnTheWave x={left} tilts>
          <BannerIcon banner={banner} />
        </OnTheWave>
      )}
      {line(banner.first, left + lead, 'textFirst', 600, 1)}
      {line(
        banner.second,
        left + (isQuote ? lead : 0),
        'textSecond',
        isQuote ? 600 : 400,
        isQuote ? 1 : 0.92,
      )}
      {/* The wooden rod that keeps the front edge open. */}
      <g clipPath={window('rod')}>
        <g fill="none" strokeWidth={CLOTH + 9}>
          {flow}
          <use href={href('middle')} stroke={TOW.rope} />
        </g>
      </g>
      <g clipPath={window('rodShine')}>
        <g fill="none" strokeWidth={CLOTH + 3}>
          {flow}
          <use href={href('middle')} stroke={TOW.rodShine} />
        </g>
      </g>
    </g>
  );
}

function BannerIcon({ banner }: { banner: PlacedBanner }) {
  if (banner.icon === 'initial') {
    return (
      <>
        <circle cx="10" cy="-10" r="10" fill={TOW.badge} />
        <text
          x="10"
          y="-5"
          textAnchor="middle"
          fontSize="14"
          fontWeight="700"
          fill={COLOR.plum}
        >
          {banner.initial}
        </text>
      </>
    );
  }
  return (
    <g
      transform="translate(0 -19) scale(.75)"
      fill="none"
      stroke={COLOR.lightText}
      strokeWidth={banner.icon === 'check' ? 2.2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {iconShape(banner.icon)}
    </g>
  );
}

/** Lets something small lie on the cloth: it goes up and down with the wave and tilts with it. */
function OnTheWave({ x, tilts = false, children }: { x: number; tilts?: boolean; children: ReactNode }) {
  const wave = onTheWave(x);
  return (
    <g transform={`translate(${f1(x)} 0)`}>
      <g transform={`translate(0 ${wave.y})`}>
        <animateTransform
          attributeName="transform"
          type="translate"
          values={wave.heights}
          {...LOOP}
        />
        <g transform={`rotate(${tilts ? wave.tilt : 0})`}>
          {tilts && (
            <animateTransform
              attributeName="transform"
              type="rotate"
              values={wave.tilts}
              {...LOOP}
            />
          )}
          {children}
        </g>
      </g>
    </g>
  );
}

const KNOT = 'M1-6C6-4 7 5 2 9M4.5-6.5C9.5-4 10 5.5 5.5 9.5';

/** Strings between the banners, the two strings at the front, the rope and its knot. */
function Rope({
  id,
  device,
  placed,
}: {
  id: string;
  device: Device;
  placed: readonly PlacedBanner[];
}) {
  const { tail, rope, bridle } = LINE[device];
  const front = placed[0]?.front ?? 0;
  const ring = front + bridle;

  const strings = (t: number) =>
    `M${f1(front)} ${f1(waveY(front, t) - HALF + 1)}L${f1(ring)} ${f1(waveY(ring, t))}` +
    `L${f1(front)} ${f1(waveY(front, t) + HALF - 1)}`;
  const line = (t: number) => {
    const y = waveY(ring, t);
    return (
      `M${f1(ring)} ${f1(y)}C${f1(ring + rope * 0.42)} ${f1(y + 2)} ` +
      `${f1(tail.x - rope * 0.34)} ${f1(tail.y - 20 - y * 0.8)} ${f1(tail.x)} ${f1(tail.y)}`
    );
  };
  const moves = (path: (t: number) => string) => (
    <animate attributeName="d" values={eachStep(path)} {...LOOP} />
  );

  return (
    <>
      {placed.slice(1).map((banner, i) => {
        const before = placed[i]?.back ?? 0;
        return (
          <g key={i} clipPath={`url(#${id}string${i})`}>
            <clipPath id={`${id}string${i}`}>
              <rect
                x={f1(banner.front)}
                y={-WINDOW}
                width={f1(before - banner.front + 2)}
                height={2 * WINDOW}
              />
            </clipPath>
            <g fill="none" stroke={COLOR.plum} strokeWidth="1.5">
              <Flow />
              <use href={`#${id}middle`} y={-HALF + 3} />
              <use href={`#${id}middle`} y={HALF - 3} />
            </g>
          </g>
        );
      })}
      <path d={strings(0)} fill="none" stroke={COLOR.plum} strokeWidth="1.5" strokeLinejoin="round">
        {moves(strings)}
      </path>
      <path d={line(0)} fill="none" stroke={TOW.rope} strokeWidth="3.4" strokeLinecap="round">
        {moves(line)}
      </path>
      <path
        d={line(0)}
        fill="none"
        stroke={TOW.ropeTwist}
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeDasharray="3 3.4"
      >
        {moves(line)}
      </path>
      <OnTheWave x={ring}>
        <circle r="3.6" fill="none" stroke={TOW.rope} strokeWidth="2.2" />
      </OnTheWave>
      <g transform={`translate(${f1(tail.x)} ${f1(tail.y)})`} fill="none" strokeLinecap="round">
        <path d={KNOT} stroke={TOW.rope} strokeWidth="3.6" />
        <path d={KNOT} stroke={TOW.ropeTwist} strokeWidth="1.6" strokeDasharray="2.4 2.6" />
        <path d="M0 0C-5 5-6 9-4 14M0 0C1 6 0 10 3 13" stroke={TOW.rope} strokeWidth="2.6" />
        <circle r="4.2" fill={COLOR.plum} stroke={TOW.rope} strokeWidth="1.4" />
      </g>
    </>
  );
}
