import { useMemo } from 'react';
import type { LinkContent } from '../content';
import type { KeyboardSize } from '../layout';
import { buildKeyboard } from './buildKeyboard';
import { CREATE_TEXT, CreateLabel } from './CreateLabel';
import { KeyBed } from './KeyBed';
import { KeyButton, KeyLabel, KeyLink } from './KeyButton';

interface KeyboardProps {
  size: KeyboardSize;
  links: Record<'left' | 'below' | 'right', LinkContent>;
  onCreate: () => void;
}

/** Reading and tab order of the white keys. */
const LINK_SLOTS = ['left', 'below', 'right'] as const;

/** The curved keyboard. One solid plum key, three white keys, and plain keys around them. */
export function Keyboard({ size, links, onCreate }: KeyboardProps) {
  const shape = useMemo(() => buildKeyboard(size), [size]);

  return (
    <>
      <KeyBed shape={shape} />
      <KeyButton shape={shape.keys.main} label={CREATE_TEXT} onClick={onCreate}>
        <CreateLabel place={shape.keys.main.label} />
      </KeyButton>
      <nav aria-label="Explore One">
        {LINK_SLOTS.map((slot) => {
          const { label, href, tight = false } = links[slot];
          return (
            <KeyLink key={slot} shape={shape.keys[slot]} href={href}>
              <KeyLabel place={shape.keys[slot].label} tight={tight}>
                {label}
              </KeyLabel>
            </KeyLink>
          );
        })}
      </nav>
    </>
  );
}
