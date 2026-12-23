/**
 * Extends a small button to a 44px touch target without changing how it looks.
 * Only a touch screen gets the reach; a mouse keeps the drawn size. The press
 * ripple clips itself, so letting the button overflow shows nothing new.
 */
const REACH =
  "[@media(pointer:coarse)]:overflow-visible [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-x-0 [@media(pointer:coarse)]:after:content-['']";

/** `size="compact"`: 36px on touch. The extra pixel covers an outline border. */
export const COMPACT_TOUCH_REACH = `${REACH} [@media(pointer:coarse)]:after:-inset-y-[5px]`;

/** `size="row"`: 28px, inside its own taller list row. */
export const ROW_TOUCH_REACH = `${REACH} [@media(pointer:coarse)]:after:-inset-y-[9px]`;
