/** How many colours stand in for a photo. The colours themselves live with each avatar's styles. */
const TONES = 5;

/** The same person always gets the same colour. */
export function personTone(identity: string): number {
  let sum = 0;
  for (const letter of identity.trim().toLowerCase()) sum = (sum * 31 + letter.charCodeAt(0)) >>> 0;
  return sum % TONES;
}
