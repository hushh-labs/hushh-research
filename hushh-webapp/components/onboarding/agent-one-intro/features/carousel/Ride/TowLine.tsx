import { memo, useId, type CSSProperties, type ReactNode } from 'react';
import { Icon } from '../../../components/icons';
import type { BannerText } from '../../../content';
import type { Device } from '../../../device';
import { f1, fixed } from '../../../lib/num';
import { textPieces } from '../../../lib/textPieces';
import type { Weight } from '../../../lib/textWidth';
import { useFontReady } from '../../../lib/useFontReady';
import { useOnePerFrame } from '../../../lib/useOnePerFrame';
import { COLOR, RIDE as TOW, TONE } from '../../../theme/colors';
import { CLOTH, LINE, placeBanners, type PlacedBanner } from './measures';
import {
  pieceOnTheWave,
  WAVE,
  WAVE_STRETCH,
  WAVE_TILT,
  waveCurve,
} from './wave';
import styles from './TowLine.module.css';

interface TowLineProps {
  banners: readonly BannerText[];
  device: Device;
  /** Seconds since the wave set off. Banners that join later wave along with the rest. */
  now: () => number;
  /** Set when the banners roll open from their rods: the moment they began to. */
  opensAt?: number | undefined;
  /** Only the first copy on the belt is read out. */
  isCopy?: boolean;
  /** Banners that came loose: no strings. They fly away. */
  isLoose?: boolean;
}

const HALF = CLOTH / 2;
/** The windows a banner is seen through reach this far past the cloth, for the waves. */
const WINDOW = HALF + 16;
/** One stitch and the gap after it. */
const STITCH = WAVE.length / 22;
const LETTER_SPACING = -0.14;
/** Room for the letters above the line they stand on. */
const ABOVE = 15;
/** The second line of a banner is a little lighter. */
const FAINT = `color-mix(in srgb, ${COLOR.lightText} 92%, transparent)`;

/** Turns design units into pixels, and a place on the cloth into the way it moves. */
function drawing(scale: number) {
  const px = (value: number) => `${fixed(value * scale, 2)}px`;
  /**
   * Goes up by `rise` with the wave at one place. The angle is largest either halfway up
   * (`halfway`, like the cloth itself) or at the top.
   */
  const moves = (at: number, rise: number, angle: number, isSteepest: 'halfway' | 'atTop') => {
    const phase = (2 * Math.PI * at) / WAVE.length;
    const [sin, cos] = [Math.sin(phase), Math.cos(phase)];
    const [turn, later] = isSteepest === 'halfway' ? [cos, -sin] : [sin, cos];
    return {
      '--up': px(rise * sin),
      '--up-later': px(rise * cos),
      '--turn': `${fixed(angle * turn, 2)}deg`,
      '--turn-later': `${fixed(angle * later, 2)}deg`,
    } as CSSProperties;
  };
  return {
    px,
    /** Lies on the cloth. */
    lie: (at: number) => moves(at, WAVE.height, WAVE_TILT, 'halfway'),
    /** Stands upright between two places on the wave. */
    lean: (x0: number, x1: number) => {
      const { middle, rise, lean } = pieceOnTheWave(x0, x1);
      return moves(middle, rise, lean, 'halfway');
    },
    /** Goes along with the wave at one place, by its own share. */
    swing: (at: number, rise: number, lean: number) => moves(at, rise, lean, 'atTop'),
    box: (left: number, top: number, width: number, height: number): CSSProperties => ({
      left: px(left),
      top: px(top),
      width: px(width),
      height: px(height),
    }),
  };
}

type Drawing = ReturnType<typeof drawing>;

const waveStart = (moment: number) => `${fixed(-moment % WAVE.seconds, 3)}s`;

/** The place the tow line is drawn at, and the numbers all its parts move by. */
function lineStyle(device: Device) {
  const { scale, row } = LINE[device];
  const { px } = drawing(scale);
  return {
    top: `${f1(row)}px`,
    '--above': px(ABOVE),
    '--wave-time': `${WAVE.seconds}s`,
    '--wave-back': px(-WAVE.length),
  } as CSSProperties;
}

/**
 * Three cloth banners, the way a small plane tows them. The cloth is one long wavy ribbon; each
 * banner is a window in it, so the wave runs through all three.
 */
export const TowLine = memo(function TowLine({
  banners,
  device,
  now,
  opensAt,
  isCopy = false,
  isLoose = false,
}: TowLineProps) {
  const id = useId();
  const isFontReady = useFontReady();
  // Rolled up they cannot be seen yet, so there is time to bring them in one by one.
  const moments = useOnePerFrame(banners.length, now);
  const draw = drawing(LINE[device].scale);
  const placed = placeBanners(banners, device);
  const spoken = banners
    .map(({ first, second }) => `${first} ${second}`.replace(/[“”]/g, ''))
    .join(', ');

  return (
    <div
      className={styles.towLine}
      style={lineStyle(device)}
      {...(isCopy || isLoose
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': `Banners: ${spoken}` })}
    >
      {!isLoose &&
        placed.slice(1).map((banner, i) => {
          const moment = moments[i + 1];
          return (
            moment !== undefined && (
              <Strings
                key={i}
                x0={banner.front}
                x1={(placed[i]?.back ?? 0) + 2}
                moment={moment}
                draw={draw}
              >
                {(x0, x1) => `M${x0} ${-HALF + 3}H${x1}M${x0} ${HALF - 3}H${x1}`}
              </Strings>
            )
          );
        })}
      {placed.map((banner, i) => {
        const moment = moments[i];
        return (
          moment !== undefined && (
            <Banner
              key={i}
              id={`${id}${i}`}
              index={i}
              banner={banner}
              stitchesFrom={(placed.at(-1)?.back ?? 0) - 20}
              moment={moment}
              late={opensAt === undefined ? undefined : moment - opensAt}
              isFontReady={isFontReady}
              draw={draw}
            />
          )
        );
      })}
    </div>
  );
});

interface BannerProps {
  id: string;
  index: number;
  banner: PlacedBanner;
  /** The end of the line, where the first stitch is. */
  stitchesFrom: number;
  /** When it came in, in seconds since the wave set off. */
  moment: number;
  /** Seconds between the moment the banners began to open and the moment this one came in. */
  late: number | undefined;
  isFontReady: boolean;
  draw: Drawing;
}

const Banner = memo(function Banner({
  id,
  index,
  banner,
  stitchesFrom,
  moment,
  late,
  isFontReady,
  draw,
}: BannerProps) {
  const { front, back, width, lead, isLast, isQuote = false, tone } = banner;
  const { px, box } = draw;
  const left = back + (isLast ? 26 : 14);

  // Windows and what flows by behind them: one wave more than the window shows.
  const flowing = (from: number, wide: number, children: ReactNode) => (
    <svg
      className={styles.flow}
      viewBox={`${f1(from)} ${-WINDOW} ${f1(wide + WAVE.length)} ${2 * WINDOW}`}
      style={{ width: px(wide + WAVE.length), height: px(2 * WINDOW) }}
      aria-hidden="true"
    >
      {children}
    </svg>
  );

  const sewn = back + (isLast ? 20 : 6);
  const sewnWidth = width - (isLast ? 29 : 15);
  const [from, to] = [back - 4, front + WAVE.length + 4];
  const lower = waveCurve(from, to, HALF, true);
  const line = (offset: number) => {
    const { start, curve } = waveCurve(from, to, offset);
    return `M${start}${curve}`;
  };
  const ribbon = `${line(-HALF)}L${lower.start}${lower.curve}Z`;

  return (
    <div
      className={`${styles.banner} ${late === undefined ? '' : styles.opens}`}
      data-order={index}
      style={
        {
          left: px(front),
          '--wave-start': waveStart(moment),
          '--late': `${fixed(late ?? 0, 3)}s`,
        } as CSSProperties
      }
    >
      <div
        className={styles.window}
        style={{
          ...box(-width, -WINDOW, width, 2 * WINDOW),
          ...(isLast && { clipPath: `polygon(0 0, 100% 0, 100% 100%, 0 100%, ${px(15)} 50%)` }),
        }}
      >
        {flowing(
          back,
          width,
          <>
            <defs>
              <linearGradient id={`${id}color`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor={TONE[tone].top} />
                <stop offset=".75" stopColor={TONE[tone].face} />
              </linearGradient>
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
            </defs>
            <path d={ribbon} transform="translate(0 3.4)" fill={TONE[tone].side} />
            <path d={ribbon} fill={`url(#${id}color)`} />
            <path d={ribbon} fill={`url(#${id}folds)`} />
          </>,
        )}
      </div>
      <div
        className={`${styles.window} ${styles.stitches}`}
        style={
          {
            ...box(sewn - front, -WINDOW, sewnWidth, 2 * WINDOW),
            '--slits': slits(px, stitchesFrom - sewn),
          } as CSSProperties
        }
      >
        {flowing(
          sewn,
          sewnWidth,
          <g fill="none" stroke={COLOR.lightText} strokeOpacity=".5" strokeWidth="1.1">
            <path d={line(-HALF + 5.5)} />
            <path d={line(HALF - 5.5)} />
          </g>,
        )}
      </div>
      <BannerIcon banner={banner} x={left} draw={draw} />
      <Words
        text={banner.first}
        x={left + lead}
        below={-5}
        weight={600}
        front={front}
        isFontReady={isFontReady}
        draw={draw}
      />
      <Words
        text={banner.second}
        x={left + (isQuote ? lead : 0)}
        below={15}
        weight={isQuote ? 600 : 400}
        isFaint={!isQuote}
        front={front}
        isFontReady={isFontReady}
        draw={draw}
      />
      {/* The wooden rod that keeps the front edge open. */}
      <svg
        className={`${styles.piece} ${styles.lean}`}
        viewBox={`-3.4 ${-HALF - 4.5} 4.4 ${CLOTH + 9}`}
        style={{ ...box(-3.4, -HALF - 4.5, 4.4, CLOTH + 9), ...draw.lean(front - 3.4, front + 1) }}
        aria-hidden="true"
      >
        <rect x="-3.4" y={-HALF - 4.5} width="4.4" height={CLOTH + 9} fill={TOW.rope} />
        <rect x="-2.4" y={-HALF - 1.5} width="1.1" height={CLOTH + 3} fill={TOW.rodShine} />
      </svg>
    </div>
  );
});

/** Openings for the stitches, `from` being where one of them starts. */
function slits(px: Drawing['px'], from: number) {
  const first = ((from % STITCH) + STITCH) % STITCH;
  const at = (value: number) => px(first - STITCH + value);
  // A stitch has round ends that reach a little past it on both sides.
  return (
    `repeating-linear-gradient(90deg, transparent ${at(-0.6)}, #000 ${at(-0.1)}, ` +
    `#000 ${at(STITCH * 0.56 + 0.1)}, transparent ${at(STITCH * 0.56 + 0.6)}, ` +
    `transparent ${at(STITCH - 0.6)})`
  );
}

interface WordsProps {
  text: string;
  /** Where the line starts, and how far below the middle of the cloth it runs. */
  x: number;
  below: number;
  weight: Weight;
  isFaint?: boolean;
  front: number;
  isFontReady: boolean;
  draw: Drawing;
}

/** A line of text on the cloth, two or three letters at a time. */
function Words({ text, x, below, weight, isFaint = false, front, isFontReady, draw }: WordsProps) {
  const { px } = draw;
  // The closing quote mark hangs a little loose on a curved line; this pulls it in.
  const hasQuote = text.endsWith('”');
  const pieces = textPieces(hasQuote ? text.slice(0, -1) : text, weight, LETTER_SPACING, isFontReady);
  const last = pieces.at(-1);
  const quote = hasQuote ? textPieces('”', weight, LETTER_SPACING, isFontReady)[0] : undefined;
  const all =
    quote && last
      ? [...pieces, { ...quote, start: last.start + last.width - 2.6 }]
      : pieces;

  return all.map((piece) => {
    const middle = x + (piece.start + piece.width / 2) / WAVE_STRETCH;
    return (
      <span
        key={piece.start}
        className={styles.letters}
        style={{
          left: px(middle - piece.width / 2 - front),
          top: px(below - ABOVE),
          transformOrigin: `${px(piece.width / 2)} ${px(ABOVE)}`,
          fontSize: px(14),
          fontWeight: weight,
          letterSpacing: px(LETTER_SPACING),
          color: isFaint ? FAINT : undefined,
          ...draw.lie(middle),
        }}
      >
        {piece.text}
      </span>
    );
  });
}

function BannerIcon({ banner, x, draw }: { banner: PlacedBanner; x: number; draw: Drawing }) {
  const { box, px } = draw;
  const left = x - banner.front;
  return (
    <div
      className={styles.icon}
      style={{ ...box(left, -20, 20, 20), transformOrigin: `0 ${px(20)}`, ...draw.lie(x) }}
      aria-hidden="true"
    >
      {banner.icon === 'initial' ? (
        <svg viewBox="0 -20 20 20">
          <circle cx="10" cy="-10" r="10" fill={TOW.badge} />
          <text x="10" y="-5" textAnchor="middle" fontSize="14" fontWeight="700" fill={COLOR.plum}>
            {banner.initial}
          </text>
        </svg>
      ) : (
        <Icon
          name={banner.icon}
          strokeWidth={banner.icon === 'check' ? 2.2 : 1.8}
          style={{ position: 'absolute', ...box(0, 1, 18, 18) }}
        />
      )}
    </div>
  );
}

const KNOT = 'M1-6C6-4 7 5 2 9M4.5-6.5C9.5-4 10 5.5 5.5 9.5';
/** The rope is steep, so it takes a few upright strips to bend it. */
const STRIPS = 5;

/**
 * The rope with its knot, and the two strings at its front end. It is the same for every slide, so
 * it stays while the banners change.
 */
export const Rope = memo(function Rope({ device, moment = 0 }: { device: Device; moment?: number }) {
  const { scale, tail, rope, bridle } = LINE[device];
  const draw = drawing(scale);
  const { box, px } = draw;
  const front = tail.x - rope - bridle;
  const ring = front + bridle;

  // The rope at rest, and how much of the ring's way up and down each of its points goes along.
  const path =
    `M${f1(ring)} 0C${f1(ring + rope * 0.42)} 2 ` +
    `${f1(tail.x - rope * 0.34)} ${f1(tail.y - 20)} ${f1(tail.x)} ${f1(tail.y)}`;
  const share = shareOfRing(rope);
  const strips = Array.from({ length: STRIPS }, (_, i) => {
    const [x0, x1] = [(rope * i) / STRIPS, (rope * (i + 1)) / STRIPS];
    const [y0, y1] = [WAVE.height * share(x0), WAVE.height * share(x1)];
    return {
      // Strips overlap a little, so no light comes through; the ends have room for their caps.
      from: ring + x0 - (i === 0 ? 3 : 0.4),
      to: ring + x1 + (i === STRIPS - 1 ? 3 : 0.4),
      middle: ring + (x0 + x1) / 2,
      rise: (y0 + y1) / 2,
      lean: (Math.atan((y1 - y0) / (x1 - x0)) * 180) / Math.PI,
    };
  });
  const [high, low] = [-14, tail.y + 14];

  return (
    <div
      className={styles.towLine}
      style={{ ...lineStyle(device), '--wave-start': waveStart(moment) } as CSSProperties}
      aria-hidden="true"
    >
      <Strings x0={front} x1={ring} draw={draw}>
        {(x0, x1) => `M${x0} ${-HALF + 1}L${x1} 0L${x0} ${HALF - 1}`}
      </Strings>
      {strips.map(({ from, to, middle, rise, lean }) => (
        <svg
          key={from}
          className={`${styles.piece} ${styles.lean}`}
          viewBox={`${fixed(from, 2)} ${high} ${fixed(to - from, 2)} ${fixed(low - high, 2)}`}
          style={{
            ...box(from, high, to - from, low - high),
            transformOrigin: `${px(middle - from)} 0`,
            ...draw.swing(ring, rise, lean),
          }}
          fill="none"
          aria-hidden="true"
        >
          <path d={path} stroke={TOW.rope} strokeWidth="3.4" strokeLinecap="round" />
          <path
            d={path}
            stroke={TOW.ropeTwist}
            strokeWidth="1.7"
            strokeLinecap="round"
            strokeDasharray="3 3.4"
          />
        </svg>
      ))}
      <svg
        className={`${styles.piece} ${styles.lean}`}
        viewBox="-5 -5 10 10"
        style={{ ...box(ring - 5, -5, 10, 10), ...draw.swing(ring, WAVE.height, 0) }}
        aria-hidden="true"
      >
        <circle r="3.6" fill="none" stroke={TOW.rope} strokeWidth="2.2" />
      </svg>
      <svg
        className={styles.piece}
        viewBox="-9 -9 20 27"
        style={box(tail.x - 9, tail.y - 9, 20, 27)}
        fill="none"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d={KNOT} stroke={TOW.rope} strokeWidth="3.6" />
        <path d={KNOT} stroke={TOW.ropeTwist} strokeWidth="1.6" strokeDasharray="2.4 2.6" />
        <path d="M0 0C-5 5-6 9-4 14M0 0C1 6 0 10 3 13" stroke={TOW.rope} strokeWidth="2.6" />
        <circle r="4.2" fill={COLOR.plum} stroke={TOW.rope} strokeWidth="1.4" />
      </svg>
    </div>
  );
});

/** Straight strings from x0 to x1. Both of their ends lie on the wave. */
function Strings({
  x0,
  x1,
  moment,
  draw,
  children: path,
}: {
  x0: number;
  x1: number;
  moment?: number;
  draw: Drawing;
  children: (x0: string, x1: string) => string;
}) {
  return (
    <svg
      className={`${styles.piece} ${styles.lean}`}
      viewBox={`${f1(x0 - 1)} ${-HALF - 2} ${f1(x1 - x0 + 2)} ${CLOTH + 4}`}
      style={
        {
          ...draw.box(x0 - 1, -HALF - 2, x1 - x0 + 2, CLOTH + 4),
          ...draw.lean(x0, x1),
          ...(moment !== undefined && { '--wave-start': waveStart(moment) }),
        } as CSSProperties
      }
      aria-hidden="true"
    >
      <path
        d={path(f1(x0), f1(x1))}
        fill="none"
        stroke={COLOR.plum}
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** For a point of the rope this far from the ring: its share (0 to 1) of the ring's movement. */
function shareOfRing(rope: number) {
  const points = Array.from({ length: 41 }, (_, i) => {
    const s = i / 40;
    const r = 1 - s;
    const [a, b, c, d] = [r * r * r, 3 * r * r * s, 3 * r * s * s, s * s * s];
    return { x: rope * (b * 0.42 + c * 0.66 + d), share: a + b - 0.8 * c };
  });
  return (x: number) => {
    const next = Math.max(1, points.findIndex((point) => point.x >= x - 0.001));
    const [p, q] = [points[next - 1]!, points[next]!];
    return p.share + ((q.share - p.share) * (x - p.x)) / (q.x - p.x);
  };
}
