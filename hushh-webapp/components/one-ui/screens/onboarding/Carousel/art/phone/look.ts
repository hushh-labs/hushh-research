import type { Look } from '../look';
import { headlines } from './headlines';
import { keys } from './keys';

export const look: Look = {
  id: 'cp',
  cx: 230,
  oneLine: false,
  pencil: { box: '-195 0 390 92', edge: 165, rows: 'M-165 38L165 38M-165 58L165 58M-165 75L165 75M-165 95L165 95' },
  headlines,
  keys,
  labels: {
    next: { words: [{ text: 'Next', x: 91.5, y: 40.37, turn: 1.27 }], arrow: { x: 122.7, y: 40.13, turn: -2.17, size: 16 } },
    start: {
      words: [{ text: 'Get', x: 65.18, y: 39.12, turn: 4.17 }, { text: 'started', x: 105.58, y: 40.49, turn: -0.28 }],
      arrow: { x: 145.64, y: 38.75, turn: -4.71, size: 16 },
    },
    back: { words: [{ text: 'Back', x: 64.7, y: 45.5, turn: 15.6 }] },
    skip: { words: [{ text: 'Skip', x: 61.3, y: 45.5, turn: -15.6 }] },
  },
};
