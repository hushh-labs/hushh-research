import type { Look } from '../look';
import { headlines } from './headlines';
import { keys } from './keys';

export const look: Look = {
  id: 'cd',
  cx: 1280,
  oneLine: true,
  pencil: { box: '-380 0 760 54', edge: 360, rows: 'M-360 40L360 40M-360 60L360 60' },
  headlines,
  keys,
  labels: {
    next: { words: [{ text: 'Next', x: 126.21, y: 42.94, turn: 0.5 }], arrow: { x: 166.33, y: 42.81, turn: -0.86, size: 20.6 } },
    start: {
      words: [{ text: 'Get', x: 92.34, y: 42.3, turn: 1.65 }, { text: 'started', x: 144.31, y: 43, turn: -0.11 }],
      arrow: { x: 195.87, y: 42.11, turn: -1.86, size: 20.6 },
    },
    back: { words: [{ text: 'Back', x: 84.5, y: 47.6, turn: 7 }] },
    skip: { words: [{ text: 'Skip', x: 82.5, y: 47.6, turn: -7 }] },
  },
};
