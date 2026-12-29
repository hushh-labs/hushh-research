import { useLayoutEffect, useState } from 'react';

const W = 390;
const H = 844;
const typing = () => /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable;

/**
 * The phone screens are drawn at 390 x 844. On a phone of another size the whole screen grows or shrinks as one, so nothing
 * moves and the main button is always in view. At 390 x 844 this does nothing at all.
 * `fluid` screens (splash and carousel) fit phones by themselves.
 */
export default function PhoneFit({ fluid, children }) {
  const [size, setSize] = useState([W, H]);
  useLayoutEffect(() => {
    // a keyboard that comes up makes the window lower: the screen must not shrink while someone writes
    const measure = () => setSize((old) => (typing() && old[0] === window.innerWidth ? old : [window.innerWidth, window.innerHeight]));
    setSize([window.innerWidth, window.innerHeight]);
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  const [w, h] = size;
  const asDrawn = (w === W && h === H) || (fluid && w <= 520);
  const k = Math.min(w / W, h / H, 1.35);
  // always the same two boxes, so a screen keeps its state when the window changes
  const outer = { position: 'relative', minHeight: Math.max(h, H * k), overflowX: 'hidden', background: '#faf6f0' };
  const inner = { position: 'absolute', left: (w - W * k) / 2, top: 0, width: W, minHeight: H, transform: `scale(${k})`, transformOrigin: '0 0' };
  return (
    <div style={asDrawn ? { display: 'contents' } : outer}>
      <div style={asDrawn ? { display: 'contents' } : inner}>{children}</div>
    </div>
  );
}
