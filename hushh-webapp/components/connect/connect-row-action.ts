import styles from "./connect-row-action.module.css";

/** The outer button owns the 44px touch target around the compact pill. */
export const CONNECT_ROW_ACTION_CLASSNAME =
  "!h-11 !min-h-11 min-w-11 !border-0 !bg-transparent !p-0 !text-[color:var(--app-accent)] disabled:opacity-60";
export const CONNECT_ROW_ACTION_PILL_CLASSNAME =
  `inline-flex min-h-9 items-center justify-center rounded-full border ${styles.pill}`;
