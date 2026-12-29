import Screen from '../../../lib/Screen';

export default class IntroPhoneLogic extends Screen {
  componentDidMount() {
    // drawn for a phone 390 px wide and 844 px high; this fits it to the others
    this.size = () => {
      if (!this.box) return;
      const w = this.box.clientWidth,
        h = this.box.clientHeight,
        set = (n, v) => this.box.style.setProperty(n, v);
      const k = Math.max(w / 455, Math.min(w / 390, (h - 246) / 582));
      const room = h - 582 * k - 30,
        words = Math.max(0.68, Math.min(1, room / 207));
      set('--k', k.toFixed(4));
      set('--h', words.toFixed(4));
      set('--t', Math.max(28, Math.min(64, (room - 207 * words) * 1.5 + 26)).toFixed(1) + 'px');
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
    const X0 = -300,
      Y0 = 246,
      WIDE = 550,
      HIGH = 418,
      V = 1,
      Q = 3.5;
    const T0 = 22,
      T1 = 6.5;
    // One's swing: the way in, then a true sine around a middle place
    const IN = 2.7,
      HALF = 2.9,
      AMP = 10,
      MID = 5.6,
      R = 450;
    const angle = (t) =>
      t < IN ? -54 + t * (20 + t * (29.1939 + t * (-15.7114 + t * 2.1079))) : MID + AMP * Math.cos((PI * (t - IN)) / HALF);
    // where the rope is tied to the board (page places, from the middle line) when One stands at the angle a
    const tied = (a) => {
      const m = Math.abs(a),
        g = m <= T0 ? m : T0 + T1 * Math.tanh((m - T0) / T1),
        f = a < 0 ? -g : g,
        d = R * (m - g) * RAD * Math.sign(a),
        dx = d * Math.cos(f * RAD),
        dy = -Math.abs(d) * Math.sin(Math.abs(f) * RAD);
      const s = Math.sin(f * RAD),
        k = Math.cos(f * RAD);
      return [-73.717 * k + 413.3886 * s + dx, 224 - -73.717 * s + 413.3886 * k + dy];
    };
    const HOME = tied(MID),
      FULL = (tied(MID + AMP)[0] - tied(MID - AMP)[0]) / 2,
      TOP = (FULL * PI) / HALF;
    // the flags from the top down: place on the rope, seen from the knot on the board; late: how much later they feel a move; hold: how much of it they make
    const flags = [
      { x: 44, y: -329, late: 0.24, hold: 0.8, row: 0, off: 0 },
      { x: 39, y: -273, late: 0.17, hold: 0.86, row: 1, off: 0.7 },
      { x: 30, y: -217, late: 0.1, hold: 0.92, row: 2, off: 1.4 },
    ];
    const bends = [
        { x: -13, y: -62, late: 0.02, hold: 0.99 },
        { x: -7, y: -140, late: 0.05, hold: 0.96 },
      ],
      tip = { x: 50, y: -349, late: 0.27, hold: 0.78 };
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
          ph: (2 * PI * t) / 2.3 + 0.9 * w + o.off,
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
              return b ? [p, [(s.x + b.x) / 2 + hold + 5 + 1.75 * s.w, (s.y + b.y) / 2]] : [p];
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
