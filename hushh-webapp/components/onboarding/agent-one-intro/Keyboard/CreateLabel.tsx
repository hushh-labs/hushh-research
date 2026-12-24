import { ArrowRightIcon } from '../icons';
import type { KeyShape } from './buildKeyboard';
import { alongArc } from './geometry';
import { labelPlace } from './KeyButton';
import styles from './Keyboard.module.css';

/** Words with their width in px at 14px / 700, so each can follow the curve of the key. */
const WORDS = [
  { text: 'Create', width: 46.87 },
  { text: 'your', width: 30.73 },
  { text: 'One', width: 29.16 },
] as const;
const SPACE = 2.49;
const ARROW = { size: 16, gap: 7 };

/** The label as plain text, for screen readers: the words below are placed one by one. */
export const CREATE_TEXT = WORDS.map(({ text }) => text).join(' ');

/** "Create your One" and its arrow, bent along the main key. */
export function CreateLabel({ place }: { place: KeyShape['label'] }) {
  const spots = alongArc(
    [...WORDS.map(({ width }) => width), ARROW.size],
    [SPACE, SPACE, ARROW.gap],
    place.radius,
  ).map(({ x, y, turn }) => labelPlace(place.x + x, place.y + y, turn));

  return (
    <>
      {WORDS.map(({ text }, i) => (
        <span key={text} className={styles.label} style={spots[i]}>
          {text}
        </span>
      ))}
      <ArrowRightIcon className={`${styles.label} ${styles.arrow}`} style={spots[WORDS.length]} />
    </>
  );
}
