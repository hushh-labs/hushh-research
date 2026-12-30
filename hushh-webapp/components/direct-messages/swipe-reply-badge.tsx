import { ArrowBendUpLeft } from "@/components/icons";
import styles from "./swipe-reply.module.css";

/** Drawn once per row and hidden. The swipe reveals it without a render. */
export function SwipeReplyBadge() {
  return (
    <span className={styles.badge} data-swipe-reply-badge aria-hidden="true">
      <ArrowBendUpLeft weight="bold" className="h-4 w-4" aria-hidden="true" />
    </span>
  );
}
