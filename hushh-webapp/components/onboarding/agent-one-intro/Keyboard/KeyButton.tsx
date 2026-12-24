import Link from 'next/link';
import type { CSSProperties, ReactNode } from 'react';
import type { KeyShape } from './buildKeyboard';
import styles from './Keyboard.module.css';

interface KeyProps {
  shape: KeyShape;
  children: ReactNode;
}

/** The main key: solid plum, the only one on the screen. */
export function KeyButton({
  shape,
  label,
  children,
  onClick,
}: KeyProps & { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      className={`${styles.key} ${styles.main}`}
      style={keyBox(shape)}
      onClick={onClick}
    >
      <KeyBody shape={shape}>{children}</KeyBody>
    </button>
  );
}

/** A white key that leads to another page. */
export function KeyLink({ shape, children, href }: KeyProps & { href: string }) {
  return (
    <Link className={`${styles.key} ${styles.link}`} style={keyBox(shape)} href={href}>
      <KeyBody shape={shape}>{children}</KeyBody>
    </Link>
  );
}

interface KeyLabelProps {
  place: KeyShape['label'];
  tight: boolean;
  children: string;
}

export function KeyLabel({ place, tight, children }: KeyLabelProps) {
  return (
    <span
      className={tight ? `${styles.label} ${styles.tight}` : styles.label}
      style={labelPlace(place.x, place.y, place.turn)}
    >
      {children}
    </span>
  );
}

export function labelPlace(x: number, y: number, turn: number): CSSProperties {
  return { left: x, top: y, rotate: `${turn}deg` };
}

/** Side and shadow stay still; the cap on top moves down when pressed. */
function KeyBody({ shape, children }: KeyProps) {
  const { box, corner } = shape;
  const viewBox = `${box.left} ${box.top} ${box.width} ${box.height}`;

  return (
    <>
      <svg className={styles.layer} viewBox={viewBox} aria-hidden="true">
        <path className={styles.shadow} d={shape.shadow} strokeWidth={corner * 1.6} />
        <path className={styles.side} d={shape.side} strokeWidth={corner * 1.1} />
      </svg>
      <span className={styles.cap}>
        <svg className={styles.layer} viewBox={viewBox} aria-hidden="true">
          <path className={styles.face} d={shape.face} />
        </svg>
        {children}
      </span>
    </>
  );
}

function keyBox({ box }: KeyShape): CSSProperties {
  return {
    left: `calc(50% + ${box.left}px)`,
    top: box.top,
    width: box.width,
    height: box.height,
  };
}
