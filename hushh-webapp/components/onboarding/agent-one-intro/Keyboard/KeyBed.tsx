import { useId } from 'react';
import type { KeyboardShape } from './buildKeyboard';
import styles from './Keyboard.module.css';

const GRAIN_SRC = '/intro/paper-grain.png';
const GRAIN_SIZE = 200;

/** Everything on the keyboard that is not a button: the bed, the plain keys and the grain. */
export function KeyBed({ shape }: { shape: KeyboardShape }) {
  const grainId = useId();
  const { frame, plain } = shape;

  return (
    <svg
      className={styles.bed}
      viewBox={`${frame.left} ${frame.top} ${frame.width} ${frame.height}`}
      style={{ top: frame.top, width: frame.width, height: frame.height }}
      aria-hidden="true"
    >
      <defs>
        <pattern
          id={grainId}
          x={frame.left}
          y={frame.top}
          width={GRAIN_SIZE}
          height={GRAIN_SIZE}
          patternUnits="userSpaceOnUse"
        >
          <image href={GRAIN_SRC} width={GRAIN_SIZE} height={GRAIN_SIZE} />
        </pattern>
      </defs>
      <path className={styles.bedFill} d={shape.bed} />
      <path className={styles.bedEdge} d={shape.edge} />
      <path className={styles.plainSide} d={plain.sides} strokeWidth={plain.corner * 1.1} />
      <path className={styles.plainFace} d={plain.faces} />
      <path className={styles.grain} d={shape.bed} fill={`url(#${grainId})`} />
    </svg>
  );
}
