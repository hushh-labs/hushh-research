import styles from './Mascot.module.css';

const MASCOT_SRC = '/intro/one-mascot.webp';

/**
 * One. The picture is the same on every screen and never changes: not the face, not the size,
 * not the pose. Only the eyelids, drawn on top, move.
 */
export function Mascot({ alt }: { alt: string }) {
  return (
    <div className={styles.mascot}>
      {/* eslint-disable-next-line @next/next/no-img-element -- exact raster asset under CSS eyelid overlays */}
      <img
        className={styles.picture}
        src={MASCOT_SRC}
        width={1254}
        height={1254}
        alt={alt}
        fetchPriority="high"
      />
      <Eyelids side="left" />
      <Eyelids side="right" />
    </div>
  );
}

function Eyelids({ side }: { side: 'left' | 'right' }) {
  return (
    <span className={`${styles.eye} ${styles[side]}`} aria-hidden="true">
      <span className={styles.lower} />
      <span className={styles.upper} />
    </span>
  );
}
