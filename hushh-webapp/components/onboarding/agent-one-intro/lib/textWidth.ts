/**
 * Widths of our words at 14px in Plus Jakarta Sans, as they were measured for the design.
 * They are written down so the banners and the words on the round keys are the same in every
 * browser, from the first frame on. Any other text is measured in the browser.
 */
const KNOWN: Readonly<Record<string, number>> = {
  '600|“Find time to': 84.7,
  '400|“Find time to': 81.8,
  '600|meet Sam.”': 78.7,
  '400|meet Sam.”': 75.7,
  '600|10:30 AM': 62.2,
  '400|10:30 AM': 60.3,
  '600|You are free': 77.8,
  '400|You are free': 76.3,
  '600|Reply to Sam': 85.9,
  '400|Reply to Sam': 84.1,
  '600|You press send': 98.7,
  '400|You press send': 97.3,
  '600|“Where is my': 86.3,
  '400|“Where is my': 83.1,
  '600|phone bill?”': 78.9,
  '400|phone bill?”': 75.7,
  '600|Looking for it': 86.2,
  '400|Looking for it': 84.4,
  '600|Files and notes': 97.8,
  '400|Files and notes': 96.3,
  '600|Phone bill': 63.9,
  '400|Phone bill': 62.8,
  '600|Here it is': 55.7,
  '400|Here it is': 54.6,
  '600|“Tell Mum I’m': 86.8,
  '400|“Tell Mum I’m': 82.5,
  '600|Mum': 32.9,
  '400|Mum': 32,
  '600|on my way.”': 80.6,
  '400|on my way.”': 76.2,
  '600|Location shared': 106.3,
  '400|Location shared': 104.7,
  '600|For 1 hour': 61.8,
  '400|For 1 hour': 60.3,
  '600|See you soon!': 92.9,
  '400|See you soon!': 91.2,
  '600|“Can Sam see': 91.7,
  '400|“Can Sam see': 89.6,
  '600|this file?”': 61.3,
  '400|this file?”': 57.9,
  '600|You say yes': 75.3,
  '400|You say yes': 73.5,
  '600|For 7 days only': 96.5,
  '400|For 7 days only': 94.3,
  '600|Stop sharing': 83.2,
  '400|Stop sharing': 81.8,
  '600|Anytime you like': 107.3,
  '400|Anytime you like': 104.1,
  '700|Create': 46.871795654296875,
  '700|your': 30.729873657226562,
  '700|One': 29.161880493164062,
  '700|Next': 32.40625,
  '700|Get': 25.671875,
  '700|started': 50.21875,
  '700| ': 2.4919891357421875,
};

export type Weight = 400 | 600 | 700;

let context: CanvasRenderingContext2D | null | undefined;

/** Width of one line of text at 14px. */
export function textWidth(text: string, weight: Weight): number {
  const known = KNOWN[`${weight}|${text}`];
  if (known !== undefined) return known;

  if (context === undefined) {
    context =
      typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  }
  if (!context) return text.length * 7.2;
  context.font = `${weight} 14px 'Plus Jakarta Sans', system-ui, sans-serif`;
  return context.measureText(text).width;
}
