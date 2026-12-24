import type { IntroLayout } from '../layout';
import styles from './Backdrop.module.css';

/** Rose and lilac glows that melt into each other, a warm light behind the mascot, a fine grid. */
export function Backdrop({ layout }: { layout: IntroLayout }) {
  return (
    <div className={styles.backdrop} data-layout={layout} aria-hidden="true">
      <div className={styles.grid} />
      <div className={`${styles.glow} ${styles.rose}`} />
      <div className={`${styles.glow} ${styles.lilac}`} />
      <div className={styles.light} />
    </div>
  );
}
