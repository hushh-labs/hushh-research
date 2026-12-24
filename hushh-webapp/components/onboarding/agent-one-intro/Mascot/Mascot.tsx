import styles from './Mascot.module.css';

const MASCOT_SRC = '/intro/one-mascot.webp';

/** The mascot. The picture never changes; the eyelids are drawn on top so it can blink. */
export function Mascot() {
  return (
    <div className={styles.mascot}>
      {/* eslint-disable-next-line @next/next/no-img-element -- exact splash raster with CSS eyelid overlays */}
      <img
        className={styles.picture}
        src={MASCOT_SRC}
        width={1254}
        height={1254}
        alt="One, holding a finger to its lips"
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
