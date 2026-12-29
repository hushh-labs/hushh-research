import Link from 'next/link';
import {
  Fragment,
  memo,
  useId,
  type MouseEventHandler,
  type PointerEvent,
  type ReactNode,
} from 'react';
import type { Device } from '../../device';
import { f1, fixed } from '../../lib/num';
import { useFit } from '../../lib/useFit';
import { textWidth } from '../../lib/textWidth';
import { COLOR, KEY } from '../../theme/colors';
import { Icon } from '../icons';
import { buildKeyboard, plainKeys, type BuiltKeyboard, type PlacedKey } from './buildKeyboard';
import { ringGradient, type Stop } from './gradients';
import { keyBox } from './keyBox';
import type { KeyboardKind, KeySlot } from './layouts';
import styles from './Keyboard.module.css';

interface Action {
  href: string;
  onClick?: MouseEventHandler<HTMLElement>;
  voiceControlId?: string | undefined;
}

export interface MainKey extends Action {
  words: readonly string[];
}

export interface OtherKey extends Action {
  slot: Exclude<KeySlot, 'main'>;
  /** The word on the key. A step key has none and needs `name` instead. */
  label?: string;
  name?: string;
  /** The step you are on: plum instead of rose. */
  isCurrent?: boolean;
}

interface KeyboardProps {
  device: Device;
  kind: KeyboardKind;
  main: MainKey;
  others: readonly OtherKey[];
  /** What the group of other keys is for, read out by a screen reader. */
  othersLabel: string;
  /** The headline and the text, on the open part above the keys. */
  children: ReactNode;
}

/** The curved keyboard: a bed of plain keys with a few that carry a word. */
export function Keyboard({ device, kind, main, others, othersLabel, children }: KeyboardProps) {
  const id = useId();
  const keyboard = buildKeyboard(kind, device);
  const { isBeyondDesign } = useFit(device);
  const used = ['main', ...others.map(({ slot }) => slot)].join(' ');

  return (
    <section className={styles.keyboard}>
      <KeyBed id={id} keyboard={keyboard} used={used} bleed={isBeyondDesign ? BLEED : 0} />
      {children}
      <KeyButton id={id} keyboard={keyboard} slot="main" look="main" {...main}>
        <ArcWords keyboard={keyboard} words={main.words} />
      </KeyButton>
      <nav aria-label={othersLabel}>
        {others.map(({ slot, label, name, isCurrent = false, ...action }) => (
          <KeyButton
            key={slot}
            id={id}
            keyboard={keyboard}
            slot={slot}
            look={slot.startsWith('step') ? (isCurrent ? 'current' : 'step') : 'other'}
            name={name}
            {...action}
          >
            {label && <KeyLabel keyboard={keyboard} slot={slot} label={label} />}
          </KeyButton>
        ))}
      </nav>
    </section>
  );
}

/* ---------- the bed and its plain keys ---------- */

/** How far the bed goes on below and beside the drawing, on screens of another shape. */
const BLEED = 200;

/** The largest drawing on the screen. It stays as it is while the words around it change. */
const KeyBed = memo(function KeyBed({
  id,
  keyboard,
  used,
  bleed,
}: {
  id: string;
  keyboard: BuiltKeyboard;
  /** The slots of the keys with words, with a space between them. */
  used: string;
  bleed: number;
}) {
  const { layout, bowl, rows } = keyboard;
  const { width, height, above, inset } = layout;
  const reach = layout.reach + 40;
  const rim = bowl.rim(reach);
  const last = bowl.radius + (layout.rows.at(-1)?.bottom ?? 0);
  const url = (name: string) => `url(#${id}${name})`;

  return (
    <>
      <svg
        className={styles.bed}
        aria-hidden="true"
        viewBox={`0 ${-above} ${width} ${height + above}`}
        style={{
          top: -above,
          width,
          height: height + above,
          overflow: bleed > 0 ? 'visible' : 'hidden',
        }}
      >
        <defs>
          {rows.map(({ spec }, row) => (
            <RowGradients key={row} id={`${id}${row}`} keyboard={keyboard} row={row} depth={spec.depth} />
          ))}
          {ringGradient(`${id}Bed`, bowl, bowl.radius, last, [
            [0, KEY.bedTop],
            [0.12, KEY.bed],
            [1, KEY.bedLow],
          ])}
          {ringGradient(`${id}Lip`, bowl, bowl.radius, bowl.radius + 16, [
            [0, KEY.rimShade, 0.22],
            [1, KEY.rimShade, 0],
          ])}
        </defs>
        <path d={bowl.bed(reach, height + 20 + bleed)} fill={url('Bed')} />
        <path d={rim} transform="translate(0 7)" fill="none" stroke={url('Lip')} strokeWidth="16" />
        <path d={rim} fill="none" stroke={KEY.rim} strokeWidth="1.5" strokeOpacity=".75" />
        <path
          d={rim}
          transform="translate(0 1.6)"
          fill="none"
          stroke={COLOR.white}
          strokeWidth="1.2"
          strokeOpacity=".6"
        />
        {rows.map(({ spec }, row) => {
          const keys = plainKeys(keyboard, row, used.split(' ') as KeySlot[]);
          const shadow = { ...spec, taper: spec.taper + 1, depth: spec.depth + 5 };
          const all = (draw: (key: (typeof keys)[number]) => string) => keys.map(draw).join('');
          return (
            <g key={row} strokeLinejoin="round">
              <path
                className={styles.plainShadow}
                d={all((key) => bowl.side(key, shadow))}
                fill={KEY.plainShadow}
                stroke={KEY.plainShadow}
                strokeWidth={f1(spec.corner * 1.4)}
                opacity=".26"
              />
              <path
                d={all((key) => bowl.side(key, spec))}
                fill={url(`${row}plainSide`)}
                stroke={url(`${row}plainSide`)}
                strokeWidth={f1(spec.corner * 1.1)}
              />
              <path
                d={all((key) => bowl.face(key, spec.corner))}
                fill={url(`${row}plainFace`)}
                stroke={url(`${row}edge`)}
                strokeWidth="1.2"
                strokeLinejoin="miter"
              />
              <path d={all((key) => bowl.dish(key, spec.corner, inset))} fill={url(`${row}dish`)} />
            </g>
          );
        })}
      </svg>
      <div
        className={styles.grain}
        aria-hidden="true"
        style={{
          top: -above,
          width: width + 2 * bleed,
          height: height + above + bleed,
          clipPath: `path('${bowl.shifted(bleed, above).bed(reach, height + above + 20 + bleed)}')`,
        }}
      />
    </>
  );
});

/** Light and shade that follow one row: the face, the hollow, the bright edge and the side. */
function RowGradients({
  id,
  keyboard,
  row,
  depth,
}: {
  id: string;
  keyboard: BuiltKeyboard;
  row: number;
  depth: number;
}) {
  const { bowl, layout } = keyboard;
  const spec = layout.rows[row];
  if (!spec) return null;
  const inner = bowl.radius + spec.top;
  const outer = bowl.radius + spec.bottom;
  const hasWords = Object.keys(spec.slots).length > 0;
  const kinds = hasWords ? (['plain', 'other', 'main'] as const) : (['plain'] as const);
  const white = COLOR.white;

  return (
    <>
      {kinds.map((kind) =>
        ringGradient(`${id}${kind}Face`, bowl, inner, outer, [
          [0, KEY[kind].top],
          [0.5, KEY[kind].mid],
          [1, KEY[kind].low],
        ]),
      )}
      {ringGradient(
        `${id}plainSide`,
        bowl,
        outer - 4,
        outer + depth,
        [
          [0, KEY.plain.sideTop],
          [1, KEY.plain.sideLow],
        ],
        depth / 2,
      )}
      {ringGradient(`${id}dish`, bowl, inner, outer, [
        [0, KEY.shadow, 0.13],
        [0.45, KEY.shadow, 0.03],
        [0.7, white, 0.05],
        [1, white, 0.42],
      ])}
      {ringGradient(`${id}darkDish`, bowl, inner, outer, [
        [0, KEY.dishDark, 0.3],
        [0.45, KEY.dishDark, 0.05],
        [0.7, white, 0.03],
        [1, white, 0.17],
      ])}
      {ringGradient(`${id}edge`, bowl, inner, outer, [
        [0, white, 0.95],
        [0.35, white, 0.35],
        [1, white, 0.1],
      ])}
    </>
  );
}

/* ---------- the keys with words ---------- */

/** `main` and `current` are plum, `other` and `step` are rose. */
type Look = 'main' | 'other' | 'step' | 'current';

interface KeyButtonProps extends Action {
  id: string;
  keyboard: BuiltKeyboard;
  slot: KeySlot;
  look: Look;
  name?: string | undefined;
  children: ReactNode;
}

function placed(keyboard: BuiltKeyboard, slot: KeySlot): PlacedKey {
  const key = keyboard.slots[slot];
  if (!key) throw new Error(`This keyboard has no "${slot}" key`);
  return key;
}

/**
 * The key goes down with the finger. `:active` is no help there: a phone sets it a tenth of a
 * second later, or only when the finger is up again.
 */
const PRESS = {
  onPointerDown: ({ currentTarget, button }: PointerEvent<HTMLElement>) => {
    if (button === 0) currentTarget.setAttribute('data-pressed', '');
  },
  onPointerUp: release,
  onPointerCancel: release,
  onPointerLeave: release,
};

function release({ currentTarget }: PointerEvent<HTMLElement>) {
  currentTarget.removeAttribute('data-pressed');
}

function KeyButton({
  id,
  keyboard,
  slot,
  look,
  name,
  children,
  href,
  onClick,
  voiceControlId,
}: KeyButtonProps) {
  const { bowl, layout } = keyboard;
  const { slice, row } = placed(keyboard, slot);
  const isStep = look === 'step' || look === 'current';
  const isPlum = look === 'main' || look === 'current';
  const shape = layout.raised[isStep ? 'step' : look];
  const colors = KEY[isPlum ? 'main' : 'other'];
  const box = keyBox(bowl, slice, shape, isStep);
  const side = `${id}${slot}Side`;
  const sideStops: Stop[] = [
    [0, colors.sideTop],
    [1, colors.sideLow],
  ];
  const shadow = look === 'main' ? 0.42 : 0.3;
  const foot = { ...shape, taper: shape.taper + 3, depth: shape.depth + 7 };
  const className = `${styles.key} ${styles[look]} ${isStep ? styles.small : ''}`;
  const style = {
    left: `calc(50% + ${f1(box.left - bowl.centerX)}px)`,
    top: box.top,
    width: box.width,
    height: box.height,
  };
  const body = (
    <>
      <svg className={styles.drawing} viewBox={box.viewBox} aria-hidden="true">
        <defs>
          {ringGradient(
            side,
            bowl,
            slice.outer - 4,
            slice.outer + shape.depth,
            sideStops,
            shape.depth / 2,
          )}
        </defs>
        <path
          className={styles.shadow}
          d={bowl.side(slice, foot)}
          fill={KEY.shadow}
          fillOpacity={shadow}
          stroke={KEY.shadow}
          strokeOpacity={shadow}
          strokeWidth={f1(shape.corner * 1.5)}
          strokeLinejoin="round"
        />
        <path
          className={styles.side}
          d={bowl.side(slice, shape)}
          fill={`url(#${side})`}
          stroke={`url(#${side})`}
          strokeWidth={f1(shape.corner * 1.1)}
          strokeLinejoin="round"
        />
      </svg>
      <span className={styles.cap}>
        <svg className={styles.drawing} viewBox={box.viewBox} aria-hidden="true">
          <path
            className={styles.face}
            d={bowl.face(slice, shape.corner)}
            fill={`url(#${id}${row}${isPlum ? 'main' : 'other'}Face)`}
            stroke={`url(#${id}${row}edge)`}
            strokeWidth={isStep ? 1 : 1.4}
            strokeOpacity={isPlum ? 0.6 : 1}
          />
          <path
            d={bowl.dish(slice, shape.corner - 1, layout.inset * (isStep ? 0.8 : 1.25))}
            fill={`url(#${id}${row}${isPlum ? 'darkDish' : 'dish'})`}
          />
        </svg>
        {children}
      </span>
    </>
  );

  // Page navigation keys remain real Next.js links; in-flow actions render as buttons.
  if (!onClick && href.startsWith('/') && look !== 'current') {
    return (
      <Link
        className={className}
        href={href}
        aria-label={name}
        data-voice-control-id={voiceControlId}
        style={style}
        {...PRESS}
      >
        {body}
      </Link>
    );
  }

  return (
    <button
      type="button"
      className={className}
      onClick={onClick}
      aria-label={name}
      aria-current={look === 'current' ? 'step' : undefined}
      data-voice-control-id={voiceControlId}
      style={style}
      {...PRESS}
    >
      {body}
    </button>
  );
}

/** One word in the middle of a key, turned with the key. */
function KeyLabel({
  keyboard,
  slot,
  label,
}: {
  keyboard: BuiltKeyboard;
  slot: KeySlot;
  label: string;
}) {
  const { bowl, layout } = keyboard;
  const { slice } = placed(keyboard, slot);
  const box = keyBox(bowl, slice, layout.raised.other, false);
  const { x, y, turn } = bowl.middle(slice);
  return (
    <span
      className={`${styles.word} ${label.length > 9 ? styles.tight : ''}`}
      style={{
        left: `${f1(x - box.left)}px`,
        top: `${f1(y - box.top)}px`,
        rotate: `${f1(turn)}deg`,
      }}
    >
      {label}
    </span>
  );
}

/** The words of the main key and its arrow, one after the other along the curve of the key. */
function ArcWords({ keyboard, words }: { keyboard: BuiltKeyboard; words: readonly string[] }) {
  const { bowl, layout } = keyboard;
  const { slice } = placed(keyboard, 'main');
  const box = keyBox(bowl, slice, layout.raised.main, false);
  const { x, y, radius } = bowl.middle(slice);
  const scale = layout.textScale;

  const space = textWidth(' ', 700) * scale;
  const widths = words.map((word) => textWidth(word, 700) * scale);
  const arrow = 16 * scale;
  const total =
    widths.reduce((sum, width) => sum + width, 0) + space * (words.length - 1) + 7 * scale + arrow;

  const place = (middle: number) => {
    const angle = middle / radius;
    return {
      left: `${fixed(x - box.left + radius * Math.sin(angle), 2)}px`,
      top: `${fixed(y - box.top - radius + radius * Math.cos(angle), 2)}px`,
      rotate: `${fixed((-angle * 180) / Math.PI, 2)}deg`,
    };
  };

  const middles = widths.map((width, i) => {
    const start =
      -total / 2 +
      widths.slice(0, i).reduce((sum, w) => sum + w, 0) +
      space * i;
    return start + width / 2;
  });
  return (
    <>
      {words.map((word, i) => (
        <Fragment key={word}>
          {i > 0 && ' '}
          <span className={styles.word} style={place(middles[i] ?? 0)}>
            {word}
          </span>
        </Fragment>
      ))}
      <Icon
        name="arrow"
        className={styles.word}
        strokeWidth={2}
        style={{ ...place(total / 2 - arrow / 2), width: layout.arrow, height: layout.arrow }}
      />
    </>
  );
}
