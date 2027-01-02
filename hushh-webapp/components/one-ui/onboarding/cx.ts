/** Joins class names and leaves out what is not set. */
export const cx = (...names: (string | false | undefined)[]) => names.filter(Boolean).join(' ');
