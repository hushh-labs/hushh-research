import styles from './Background.module.css';

/** Soft light on warm paper. It melts from one shade into the next, with no edge anywhere. */
export function Background() {
  return (
    <div className={styles.background} aria-hidden="true">
      <div className={`${styles.layer} ${styles.rose}`} />
      <div className={`${styles.layer} ${styles.lilac}`} />
      <div className={`${styles.layer} ${styles.honey}`} />
      <div className={`${styles.layer} ${styles.grid}`} />
      <div className={`${styles.layer} ${styles.grain}`} />
    </div>
  );
}
