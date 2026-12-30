import Screen from '../../../lib/Screen';

export default class IntroDesktopLogic extends Screen {
  componentDidMount() {
    // drawn for a window 900 px high; a lower or narrower one gets the same picture, smaller, and a very big one the same picture, bigger
    this.size = () => {
      if (!this.box) return;
      const w = this.box.clientWidth,
        h = this.box.clientHeight,
        set = (n, v) => this.box.style.setProperty(n, v);
      const k = Math.max(w / 2560, Math.min(1, h / 900, w / 1140), Math.min(h / 1110, w / 1140));
      set('--k', k.toFixed(4));
      set('--y', Math.max(0, h - 1110 * k).toFixed(1) + 'px');
    };
    this.size();
    this.eye = new ResizeObserver(this.size);
    this.eye.observe(this.box);
    // one rope, three flags. The cloth and the rope are rendered pictures; this lays them on their true shape for every frame of the screen
    const cv = this.box && this.box.querySelector('.wind canvas'),
      kit = this.box && this.box.querySelector('.wind img');
    if (!cv || !kit) return;
    const pen = cv.getContext('2d'),
      PI = Math.PI,
      RAD = PI / 180;
    if (!pen) return;
    let clock = cv.getAnimations ? cv.getAnimations()[0] || null : null;
    const X0 = -1040,
      Y0 = 160,
      WIDE = 1470,
      HIGH = 512,
      V = 1.7143,
      Q = 3.5;
    // One's swing: the way in, then a true sine around a middle place
    const IN = 3.5,
      HALF = 3.4,
      AMP = 11.4,
      MID = 4.4,
      R = 1600;
    const angle = (t) =>
      t < IN ? -37 + t * (12 + t * (10.709 + t * (-4.1323 + t * 0.3784))) : MID + AMP * Math.cos((PI * (t - IN)) / HALF);
    // where the rope is tied to the board (page places, from the middle line) when One stands at the angle a
    const tied = (a) => {
      const f = a,
        dx = 0,
        dy = 0;
      const s = Math.sin(f * RAD),
        k = Math.cos(f * RAD);
      return [-131.7971 * k + 1536.7035 * s + dx, -908 - -131.7971 * s + 1536.7035 * k + dy];
    };
    const HOME = tied(MID),
      FULL = (tied(MID + AMP)[0] - tied(MID - AMP)[0]) / 2,
      TOP = (FULL * PI) / HALF;
    // the flags from the top down: place on the rope, seen from the knot on the board; late: how much later they feel a move; hold: how much of it they make
    const flags = [
      { x: -32, y: -346, late: 0.13, hold: 0.93, row: 0, off: 0 },
      { x: -42, y: -267, late: 0.09, hold: 0.95, row: 1, off: 0.7 },
      { x: -53, y: -188, late: 0.05, hold: 0.97, row: 2, off: 1.4 },
    ];
    const bends = [
        { x: -27, y: -44, late: 0.01, hold: 1 },
        { x: -53, y: -110, late: 0.03, hold: 0.99 },
      ],
      tip = { x: -24, y: -377, late: 0.15, hold: 0.92 };
    const at = (o, t) => {
      const p = tied(clock ? angle(Math.max(0, t - o.late)) : 0),
        up = tied(clock ? angle(Math.max(0, t - o.late * 0.3)) : 0),
        calm = Math.min(1, Math.max(0, (t / IN) * 2 - 1)),
        loose = clock ? (1 - o.hold) * calm * calm * (3 - 2 * calm) : 0;
      return [p[0] + o.x + (HOME[0] - p[0]) * loose, up[1] + o.y + (HOME[1] - up[1]) * loose];
    };
    const wind = (o, t) =>
      clock
        ? Math.max(
            -1,
            Math.min(1.35, (tied(angle(Math.max(0, t - o.late + 0.03)))[0] - tied(angle(Math.max(0, t - o.late - 0.03)))[0]) / 0.06 / TOP),
          )
        : 0;
    // the cloth seen from above, from the rope to its tail: points of the middle line, and how near they look
    const S = 32,
      N = 16,
      L = 128.4;
    const shape = (ph, turn) => {
      let x = 0,
        y = 0;
      const o = [[0, 0, 1]],
        d = L / S;
      for (let k = 0; k < S; k++) {
        const u = (k + 0.5) / S,
          q = (5 + turn + 25 * Math.pow(u, 0.75) * Math.sin(ph - 6.3 * u)) * RAD;
        x -= d * Math.cos(q);
        y += d * Math.sin(q);
        const s = 400 / (400 + y);
        o.push([x * s, 175 * (1 - s), s]);
      }
      return o;
    };
    const made = Array.from({ length: N }, (_, n) => shape((2 * PI * n) / N, 0)),
      BX = -129,
      BY = -19,
      BW = 135,
      BH = 46,
      CW = 472,
      CH = 161;
    const place = (x, y, turn, size) => {
      const c = Math.cos(turn) * size,
        s = Math.sin(turn) * size;
      pen.setTransform(D * c, D * s, -D * s, D * c, (x - X0) * D, (y - Y0) * D);
    };
    let D = 1;
    // One and the rope move by the same clock, in the same frame of the screen, so the knot never leaves the board
    let one = clock ? this.box.querySelector('.one').getAnimations() : [];
    one.forEach((a) => a.pause());
    // the canvas tool stops all motion on a board while it is selected, and starts it again afterwards. The clock from before is dead then, so follow the one that runs now
    const follow = () => {
      const live = cv.getAnimations ? cv.getAnimations()[0] || null : null;
      if (live === clock) return;
      clock = live;
      one = clock ? this.box.querySelector('.one').getAnimations() : [];
      one.forEach((a) => a.pause());
    };
    // lays one rendered moment of a flag on its shape right now, in 16 upright strips
    const lay = (row, now, n, alpha) => {
      const was = made[n],
        sx = (n % 4) * CW,
        sy = (row * 4 + Math.floor(n / 4)) * CH;
      pen.globalAlpha = alpha;
      for (let k = 0; k < S; k += 2) {
        const a = was[k],
          b = was[k + 2],
          c = now[k],
          e = now[k + 2],
          r = k ? a[0] : 6,
          l = k + 2 < S ? b[0] : BX,
          w = (e[0] - c[0]) / (b[0] - a[0]),
          z = (c[2] / a[2] + e[2] / b[2]) / 2,
          t = (e[1] - c[1] - z * (b[1] - a[1])) / (b[0] - a[0]);
        pen.save();
        pen.transform(w, t, 0, z, c[0] - w * a[0], c[1] - t * a[0] - z * a[1]);
        pen.drawImage(kit, sx + ((l - BX) * CW) / BW, sy, ((r - l) * CW) / BW, CH, l, BY, r - l, BH);
        pen.restore();
      }
    };
    const ROPE = [8, 1940, 518, 36],
      TIE = [558, 1940, 108, 84],
      END = [706, 1940, 72, 108];
    const part = (b, x, y, w, h) => pen.drawImage(kit, b[0], b[1], b[2], b[3], x, y, w, h);
    const draw = () => {
      if (this.gone) return;
      follow();
      const near = Math.min(3, Math.max(1, (window.devicePixelRatio || 1) * (parseFloat(this.box.style.getPropertyValue('--k')) || 1))),
        size = Math.min(near, (Q / V) * 1.2);
      if (Math.abs(size - D) > 0.05 || cv.width < 2 || cv.width === 300) {
        D = size;
        cv.width = Math.round(WIDE * D);
        cv.height = Math.round(HIGH * D);
      }
      const t = clock ? clock.currentTime / 1000 : 0;
      one.forEach((a) => {
        a.currentTime = t * 1000;
      });
      pen.setTransform(1, 0, 0, 1, 0, 0);
      pen.globalAlpha = 1;
      pen.clearRect(0, 0, cv.width, cv.height);
      pen.imageSmoothingQuality = 'high';
      const spots = flags.map((o) => {
        const p = at(o, t),
          w = wind(o, t);
        return {
          o,
          x: p[0],
          y: p[1] + 1.2 * V * Math.sin(t * 1.7 + o.row),
          w,
          tilt: (2.5 - 4.5 * w) * RAD + 0.018 * Math.sin(t * 2.1 + o.row * 1.3),
          ph: (2 * PI * t) / 2.6 + 0.9 * w + o.off,
        };
      });
      // the flags
      pen.globalCompositeOperation = 'lighter';
      spots.forEach((s) => {
        const now = shape(s.ph, 9 - 9 * s.w),
          m = ((((s.ph / (2 * PI)) % 1) + 1) % 1) * N,
          n = Math.floor(m) % N,
          f = m - Math.floor(m);
        place(s.x, s.y, s.tilt, V);
        lay(s.o.row, now, n, 1 - f);
        if (f > 0) lay(s.o.row, now, (n + 1) % N, f);
      });
      // the rope: one smooth line through the knot on the board, two bends, the three flags and the loose end. Each flag pulls it a little to the left, and between two flags it hangs loose
      pen.globalCompositeOperation = 'source-over';
      pen.globalAlpha = 1;
      const base = tied(clock ? angle(t) : 0),
        hold = 2.6 * V,
        pts = [
          [base[0], base[1]],
          ...bends.map((o) => at(o, t)),
          ...spots
            .slice()
            .reverse()
            .flatMap((s, i, a) => {
              const p = [s.x + hold * Math.cos(s.tilt), s.y + hold * Math.sin(s.tilt)],
                b = a[i + 1];
              return b ? [p, [(s.x + b.x) / 2 + hold + 8 + 2.8 * s.w, (s.y + b.y) / 2]] : [p];
            }),
          at(tip, t),
        ],
        line = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[Math.max(0, i - 1)],
          b = pts[i],
          c = pts[i + 1],
          e = pts[Math.min(pts.length - 1, i + 2)],
          g = 10;
        for (let j = i ? 1 : 0; j <= g; j++) {
          const u = j / g,
            u2 = u * u,
            u3 = u2 * u;
          line.push(
            [0, 1].map(
              (q) =>
                0.5 *
                (2 * b[q] + (c[q] - a[q]) * u + (2 * a[q] - 5 * b[q] + 4 * c[q] - e[q]) * u2 + (3 * b[q] - a[q] - 3 * c[q] + e[q]) * u3),
            ),
          );
        }
      }
      const step = 3.6 * V,
        thick = 6 * V;
      let i = 0,
        left = 0,
        run = 0,
        last = line[0];
      while (i < line.length - 1) {
        let need = step,
          x = last[0],
          y = last[1];
        while (need > 0 && i < line.length - 1) {
          const b = line[i + 1],
            d = Math.hypot(b[0] - x, b[1] - y);
          if (d > need) {
            x += ((b[0] - x) * need) / d;
            y += ((b[1] - y) * need) / d;
            need = 0;
          } else {
            x = b[0];
            y = b[1];
            need -= d;
            i++;
          }
        }
        const d = Math.hypot(x - last[0], y - last[1]);
        if (d < 0.01) break;
        place(last[0], last[1], Math.atan2(y - last[1], x - last[0]), 1);
        pen.drawImage(kit, ROPE[0] + 12 + (run % 20) * 3.6 * 6, ROPE[1], (d / V + 0.5) * 6, ROPE[3], 0, -thick / 2, d + 0.5 * V, thick);
        last = [x, y];
        run++;
      }
      const e = line[line.length - 1],
        before = line[line.length - 4];
      place(e[0], e[1], Math.atan2(e[1] - before[1], e[0] - before[0]) + PI / 2, V);
      part(END, -6, -12, 12, 18);
      spots.forEach((s) => {
        place(s.x + hold * Math.cos(s.tilt), s.y + hold * Math.sin(s.tilt), s.tilt, V);
        part(TIE, -12, -7, 18, 14);
      });
      if (clock) requestAnimationFrame(draw);
    };
    // when the motion starts again, the drawing starts again
    cv.addEventListener('animationstart', () => {
      if (!clock && kit.complete && kit.naturalWidth) draw();
    });
    if (kit.complete && kit.naturalWidth) draw();
    else kit.addEventListener('load', draw, { once: true });
  }
  componentWillUnmount() {
    this.gone = true;
    if (this.eye) this.eye.disconnect();
  }
  renderVals() {
    return {
      screen: (el) => {
        this.box = el;
      },
    };
  }
}
