import type { Step } from '../steps';
import type { KeyShape } from './Key';
import type { Grid } from './Words';

/** A word on a key: where its middle is, in px from the corner of the key, and how far it leans, in degrees. */
export type Label = { text: string; x: number; y: number; turn: number };
export type Arrow = { x: number; y: number; turn: number; size: number };
export type KeyName = 'main' | 'back' | 'skip' | 'dot1' | 'dot2' | 'dot3' | 'dot4';

/** What is different between the phone and the desktop picture for the headline and the keys. */
export type Look = {
  /** starts every SVG id of this picture */
  id: string;
  /** the middle of the keyboard */
  cx: number;
  /** the headline on one line, and the sentences too */
  oneLine: boolean;
  pencil: { box: string; edge: number; rows: string };
  headlines: Record<Step, Grid>;
  keys: Record<KeyName, KeyShape>;
  labels: Record<'next' | 'start' | 'back' | 'skip', { words: Label[]; arrow?: Arrow }>;
};
