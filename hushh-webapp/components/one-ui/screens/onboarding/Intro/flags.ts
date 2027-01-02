// One rope behind the skateboard, with three flags. The cloth and the rope are rendered pictures in flags-sprite.webp;
// this lays them on their true shape for every frame, by the same clock that swings One, so the knot never leaves the board.

export type Knot = [x: number, y: number];
/** A place on the rope, seen from the knot. late: how many seconds later it feels a move. hold: how much of the move it makes. */
type Spot = { x: number; y: number; late: number; hold: number };
type Flag = Spot & { row: number; off: number };

export type Scene = {
  box: { x: number; y: number; w: number; h: number }; // the canvas, in px from the middle of the screen
  size: number; // how big the flags are
  swing: { arrive: number; half: number; reach: number; middle: number }; // seconds to come in, seconds for one side, degrees
  arriving: (t: number) => number; // One's angle while it comes in
  knot: (angle: number) => Knot; // where the rope is tied for that angle
  flags: Flag[]; // from the top down
  bends: Spot[];
  tip: Spot;
  wave: number; // seconds for one wave of the cloth
  slack: [number, number]; // how loose the rope hangs between two flags, at rest and in the wind
};

type Parts = { screen: HTMLElement; canvas: HTMLCanvasElement; sprite: HTMLImageElement; rider: HTMLElement };

type Strip = [x: number, y: number, scale: number];
type SpriteRect = [x: number, y: number, width: number, height: number];

const PI = Math.PI;
const RAD = PI / 180;
// the sprite: 16 moments of each flag, 4 in a row, then the rope, the tie and the loose end
const CELL_W = 472,
  CELL_H = 161,
  MOMENTS = 16;
const ROPE: SpriteRect = [8, 1940, 518, 36],
  TIE: SpriteRect = [558, 1940, 108, 84],
  END: SpriteRect = [706, 1940, 72, 108];
// one flag, in px at size 1, seen from its ring
const FLAG_X = -129,
  FLAG_Y = -19,
  FLAG_W = 135,
  FLAG_H = 46;
const STRIPS = 32,
  LENGTH = 128.4;

/** The cloth seen from above, from the rope to its tail: points of the middle line, and how near they look. */
const clothShape = (phase: number, turn: number) => {
  let x = 0,
    y = 0;
  const points: Strip[] = [[0, 0, 1]],
    d = LENGTH / STRIPS;
  for (let k = 0; k < STRIPS; k++) {
    const u = (k + 0.5) / STRIPS,
      q = (5 + turn + 25 * Math.pow(u, 0.75) * Math.sin(phase - 6.3 * u)) * RAD;
    x -= d * Math.cos(q);
    y += d * Math.sin(q);
    const near = 400 / (400 + y);
    points.push([x * near, 175 * (1 - near), near]);
  }
  return points;
};
const RENDERED = Array.from({ length: MOMENTS }, (_, n) => clothShape((2 * PI * n) / MOMENTS, 0));

/** Starts the drawing. Returns a function that stops it. */
export function startFlags({ screen, canvas, sprite, rider }: Parts, scene: Scene): () => void {
  const { box, size: V, swing, knot, flags, bends, tip, wave, slack } = scene;
  if (typeof CanvasRenderingContext2D === 'undefined') return () => {};
  const pen = canvas.getContext('2d');
  if (!pen) return () => {};

  let frame = 0;
  let D = 0; // canvas pixels for one CSS pixel

  // The CSS animation on the canvas is the clock. With reduced motion there is none: everything is drawn once, at rest.
  let clock: Animation | null = null;
  let riding: Animation[] = [];
  const follow = () => {
    const live = canvas.getAnimations?.()[0] ?? null;
    if (live === clock) return;
    clock = live;
    riding = clock ? rider.getAnimations() : [];
    riding.forEach((a) => a.pause());
  };

  const angle = (t: number) => (t < swing.arrive ? scene.arriving(t) : swing.middle + swing.reach * Math.cos((PI * (t - swing.arrive)) / swing.half));
  const tied = (t: number) => knot(clock ? angle(Math.max(0, t)) : 0);
  const home = knot(swing.middle);
  const full = (knot(swing.middle + swing.reach)[0] - knot(swing.middle - swing.reach)[0]) / 2;
  const fastest = (full * PI) / swing.half;

  const at = (o: Spot, t: number): Knot => {
    const p = tied(t - o.late),
      up = tied(t - o.late * 0.3);
    const calm = Math.min(1, Math.max(0, (t / swing.arrive) * 2 - 1));
    const loose = clock ? (1 - o.hold) * calm * calm * (3 - 2 * calm) : 0;
    return [p[0] + o.x + (home[0] - p[0]) * loose, up[1] + o.y + (home[1] - up[1]) * loose];
  };
  const windOn = (o: Spot, t: number) => (clock ? Math.max(-1, Math.min(1.35, (tied(t - o.late + 0.03)[0] - tied(t - o.late - 0.03)[0]) / 0.06 / fastest)) : 0);

  const place = (x: number, y: number, turn: number, size: number) => {
    const c = Math.cos(turn) * size,
      s = Math.sin(turn) * size;
    pen.setTransform(D * c, D * s, -D * s, D * c, (x - box.x) * D, (y - box.y) * D);
  };
  const part = (b: SpriteRect, x: number, y: number, w: number, h: number) => pen.drawImage(sprite, b[0], b[1], b[2], b[3], x, y, w, h);

  /** Lays one rendered moment of a flag on the shape it has right now, in 16 upright strips. */
  const lay = (row: number, now: Strip[], n: number, alpha: number) => {
    const was = RENDERED[n]!,
      sx = (n % 4) * CELL_W,
      sy = (row * 4 + Math.floor(n / 4)) * CELL_H;
    pen.globalAlpha = alpha;
    for (let k = 0; k < STRIPS; k += 2) {
      const a = was[k]!,
        b = was[k + 2]!,
        c = now[k]!,
        e = now[k + 2]!;
      const right = k ? a[0] : 6,
        left = k + 2 < STRIPS ? b[0] : FLAG_X;
      const w = (e[0] - c[0]) / (b[0] - a[0]),
        z = (c[2] / a[2] + e[2] / b[2]) / 2,
        t = (e[1] - c[1] - z * (b[1] - a[1])) / (b[0] - a[0]);
      pen.save();
      pen.transform(w, t, 0, z, c[0] - w * a[0], c[1] - t * a[0] - z * a[1]);
      pen.drawImage(sprite, sx + ((left - FLAG_X) * CELL_W) / FLAG_W, sy, ((right - left) * CELL_W) / FLAG_W, CELL_H, left, FLAG_Y, right - left, FLAG_H);
      pen.restore();
    }
  };

  const drawFlags = (t: number) => {
    const spots = flags.map((o) => {
      const p = at(o, t),
        w = windOn(o, t);
      return {
        row: o.row,
        w,
        x: p[0],
        y: p[1] + 1.2 * V * Math.sin(t * 1.7 + o.row),
        tilt: (2.5 - 4.5 * w) * RAD + 0.018 * Math.sin(t * 2.1 + o.row * 1.3),
        phase: (2 * PI * t) / wave + 0.9 * w + o.off,
      };
    });
    pen.globalCompositeOperation = 'lighter'; // two moments are mixed, and together they are one full flag
    for (const o of spots) {
      const now = clothShape(o.phase, 9 - 9 * o.w),
        m = ((((o.phase / (2 * PI)) % 1) + 1) % 1) * MOMENTS,
        n = Math.floor(m) % MOMENTS,
        f = m - Math.floor(m);
      place(o.x, o.y, o.tilt, V);
      lay(o.row, now, n, 1 - f);
      if (f > 0) lay(o.row, now, (n + 1) % MOMENTS, f);
    }
    pen.globalCompositeOperation = 'source-over';
    pen.globalAlpha = 1;
    return spots;
  };

  /** One smooth line through the knot, two bends, the three flags and the loose end. Between two flags the rope hangs loose. */
  const ropeLine = (t: number, spots: ReturnType<typeof drawFlags>, hold: number) => {
    const points: Knot[] = [tied(t), ...bends.map((o) => at(o, t))];
    spots
      .slice()
      .reverse()
      .forEach((o, i, all) => {
        points.push([o.x + hold * Math.cos(o.tilt), o.y + hold * Math.sin(o.tilt)]);
        const next = all[i + 1];
        if (next) points.push([(o.x + next.x) / 2 + hold + slack[0] + slack[1] * o.w, (o.y + next.y) / 2]);
      });
    points.push(at(tip, t));
    const line: Knot[] = [];
    const last = points.length - 1;
    for (let i = 0; i < last; i++) {
      const a = points[Math.max(0, i - 1)]!,
        b = points[i]!,
        c = points[i + 1]!,
        e = points[Math.min(last, i + 2)]!;
      for (let j = i ? 1 : 0; j <= 10; j++) {
        const u = j / 10,
          u2 = u * u,
          u3 = u2 * u;
        const on = (q: 0 | 1) => 0.5 * (2 * b[q] + (c[q] - a[q]) * u + (2 * a[q] - 5 * b[q] + 4 * c[q] - e[q]) * u2 + (3 * b[q] - a[q] - 3 * c[q] + e[q]) * u3);
        line.push([on(0), on(1)]);
      }
    }
    return line;
  };

  const drawRope = (line: Knot[]) => {
    const step = 3.6 * V,
      thick = 6 * V;
    let i = 0,
      run = 0,
      last = line[0]!;
    while (i < line.length - 1) {
      let need = step,
        [x, y] = last;
      while (need > 0 && i < line.length - 1) {
        const b = line[i + 1]!,
          d = Math.hypot(b[0] - x, b[1] - y);
        if (d > need) {
          x += ((b[0] - x) * need) / d;
          y += ((b[1] - y) * need) / d;
          need = 0;
        } else {
          [x, y] = b;
          need -= d;
          i++;
        }
      }
      const d = Math.hypot(x - last[0], y - last[1]);
      if (d < 0.01) break;
      place(last[0], last[1], Math.atan2(y - last[1], x - last[0]), 1);
      pen.drawImage(sprite, ROPE[0] + 12 + (run % 20) * 3.6 * 6, ROPE[1], (d / V + 0.5) * 6, ROPE[3], 0, -thick / 2, d + 0.5 * V, thick);
      last = [x, y];
      run++;
    }
    const end = line[line.length - 1]!,
      before = line[line.length - 4]!;
    place(end[0], end[1], Math.atan2(end[1] - before[1], end[0] - before[0]) + PI / 2, V);
    part(END, -6, -12, 12, 18);
  };

  const draw = () => {
    const k = parseFloat(screen.style.getPropertyValue('--k')) || 1;
    const sharp = Math.min(3, Math.max(1, (window.devicePixelRatio || 1) * k), (3.5 / V) * 1.2);
    if (Math.abs(sharp - D) > 0.05) {
      D = sharp;
      canvas.width = Math.round(box.w * D);
      canvas.height = Math.round(box.h * D);
      pen.imageSmoothingQuality = 'high';
    }
    const t = clock ? Number(clock.currentTime) / 1000 : 0;
    for (const animation of riding) animation.currentTime = t * 1000;
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.globalAlpha = 1;
    pen.clearRect(0, 0, canvas.width, canvas.height);

    const spots = drawFlags(t),
      hold = 2.6 * V;
    drawRope(ropeLine(t, spots, hold));
    for (const o of spots) {
      place(o.x + hold * Math.cos(o.tilt), o.y + hold * Math.sin(o.tilt), o.tilt, V);
      part(TIE, -12, -7, 18, 14);
    }
    if (clock) frame = requestAnimationFrame(draw);
  };

  // Rebind only when CSS starts or removes the clock. Reading animations
  // on every frame forces the browser to resolve pending style changes.
  const sync = () => {
    follow();
    cancelAnimationFrame(frame);
    if (!document.hidden && sprite.complete && sprite.naturalWidth > 0) draw();
  };
  canvas.addEventListener('animationstart', sync);
  canvas.addEventListener('animationcancel', sync);
  sprite.addEventListener('load', sync);
  document.addEventListener('visibilitychange', sync);
  sync();

  return () => {
    cancelAnimationFrame(frame);
    canvas.removeEventListener('animationstart', sync);
    canvas.removeEventListener('animationcancel', sync);
    sprite.removeEventListener('load', sync);
    document.removeEventListener('visibilitychange', sync);
  };
}
