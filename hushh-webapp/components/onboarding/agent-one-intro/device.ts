/** The two layouts of every screen. Each part reads its own numbers for each. */
export type Device = 'phone' | 'desktop';

/** From this width on, a screen gets the desktop layout. */
export const DESKTOP_QUERY = '(min-width: 760px)';

/** The size each layout is drawn at. At this size nothing is scaled. */
export const DESIGN_SIZE: Record<Device, { width: number; height: number }> = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
};

/** Up to this size of window (at scale 1) the drawing of the keyboard fills the lower part. */
const DRAWN_SIZE: typeof DESIGN_SIZE = {
  phone: DESIGN_SIZE.phone,
  desktop: { width: 2560, height: 1120 },
};

export interface Fit {
  /** How much the layout grows or shrinks. It is exactly 1 at the design size. */
  scale: number;
  /** The window has another shape than the design, so the keyboard must run on past its edges. */
  isBeyondDesign: boolean;
}

/**
 * Fits a layout into a window.
 * - A phone grows and shrinks both ways, so the whole screen is always in view.
 * - A desktop stays at 1 on most screens and only shows more background and keys. It shrinks when
 *   the window is too low for the main button, and grows on very large monitors, where the
 *   drawing of the keyboard would end before the window does.
 */
export function fitToWindow(device: Device, width: number, height: number): Fit {
  const design = DESIGN_SIZE[device];
  const drawn = DRAWN_SIZE[device];
  const wanted =
    device === 'phone'
      ? Math.min(width / design.width, height / design.height, 1.35)
      : Math.min(
          height / design.height,
          Math.max(1, width / drawn.width, height / drawn.height),
        );
  const scale = Math.max(wanted, 0.7);
  return {
    scale,
    isBeyondDesign: width / scale > drawn.width + 0.5 || height / scale > drawn.height + 0.5,
  };
}
