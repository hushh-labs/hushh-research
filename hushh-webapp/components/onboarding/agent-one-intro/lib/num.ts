/**
 * Numbers as the design writes them: rounded, with no zeros at the end.
 * An exact half goes to the even digit, so every path here is the same text as in the design.
 */
export function fixed(value: number, digits = 1): string {
  const text = roundHalfEven(value, digits);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/** The same, but the zeros stay ("4.20"). */
export function roundHalfEven(value: number, digits: number): string {
  const step = 2 ** (digits + 1);
  const isExactHalf = Number.isInteger(value * step) && Math.abs(value * step) % 2 === 1;
  if (!isExactHalf) return value.toFixed(digits);
  const scaled = Math.floor(Math.abs(value) * 10 ** digits);
  const even = (scaled + (scaled % 2)) / 10 ** digits;
  return `${value < 0 ? '-' : ''}${even.toFixed(digits)}`;
}

/** One decimal, for path data. */
export const f1 = (value: number) => fixed(value, 1);

/** A whole number; an exact half goes to the even one. */
export const whole = (value: number) => Number(roundHalfEven(value, 0));

export const degrees = (radians: number) => (radians * 180) / Math.PI;
