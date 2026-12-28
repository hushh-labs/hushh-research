import { markedParts } from "@/lib/mail/mail-search-model";
import styles from "./mail-search.module.css";

/** A text with the words of a search marked in it. */
export function Marked({ text, words }: { text: string; words: readonly string[] }) {
  return <>{markedParts(text, words).map((part, at) => (part.found ? <mark key={at} className={styles.mark}>{part.text}</mark> : part.text))}</>;
}
