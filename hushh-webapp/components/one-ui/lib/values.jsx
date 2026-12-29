/** A value inside a line of words. It has its own span, as in the design, so the spacing stays the same. */
export const text = (value) => (value === null || value === undefined || typeof value === 'boolean' ? null : <span>{String(value)}</span>);

/** The same inside an SVG text. */
export const svgText = (value) => (value === null || value === undefined || typeof value === 'boolean' ? null : <tspan>{String(value)}</tspan>);

/** The address of an imported picture. Vite gives a string, Next.js gives an object with `src`. */
export const src = (picture) => (typeof picture === 'string' ? picture : picture.src);
