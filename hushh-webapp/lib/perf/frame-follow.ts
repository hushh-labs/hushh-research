/**
 * How far a value that follows its target moves in `seconds`.
 *
 * `per60HzFrame` is the share covered in one 60 Hz frame. Applying that share on
 * every frame instead would run the motion twice as fast on a 120 Hz screen.
 */
export function followShare(per60HzFrame: number, seconds: number): number {
  return 1 - (1 - per60HzFrame) ** (seconds * 60);
}
