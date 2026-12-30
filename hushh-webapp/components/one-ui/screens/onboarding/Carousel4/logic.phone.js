import Screen from '../../../lib/Screen';

export default class Carousel4PhoneLogic extends Screen {
  state = { off: false, way: null };
  componentDidMount() {
    // people who ask for less motion get a still picture
    this.calm = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.hush = () =>
      this.root &&
      this.root.parentElement
        .querySelectorAll('svg.line')
        .forEach((s) => (this.calm.matches ? s.pauseAnimations?.() : s.unpauseAnimations?.()));
    this.hush();
    this.calm.addEventListener('change', this.hush);
    // the keyboard and the ride are drawn for a screen 390 px wide; this fits them to the phone, and leaves the words their room on a short one
    this.size = () => {
      if (!this.box) return;
      const w = this.box.clientWidth,
        h = this.box.clientHeight;
      this.box.style.setProperty('--k', Math.max(w / 455, Math.min(w / 390, (h - 204) / 505)).toFixed(4));
    };
    this.size();
    this.eye = new ResizeObserver(this.size);
    this.eye.observe(this.box);
  }
  componentWillUnmount() {
    clearTimeout(this.again);
    if (this.eye) this.eye.disconnect();
    cancelAnimationFrame(this.run);
    if (this.calm) this.calm.removeEventListener('change', this.hush);
  }
  arrive() {
    // the ride goes on from where the last screen left it
    let o = { way: 'on', from: 12.9 };
    try {
      const r = JSON.parse(sessionStorage.getItem('one-ride') || 'null');
      sessionStorage.removeItem('one-ride');
      if (r && Date.now() - r.at < 2500 && r.from > 5.4 && r.from < 18.6) o = { way: r.way, from: r.from };
    } catch (e) {}
    return o;
  }
  leave(way) {
    try {
      const a = this.root.getAnimations().find((x) => x.animationName.startsWith('ride'));
      const from = a.effect.getComputedTiming().progress * 24;
      sessionStorage.setItem('one-ride', JSON.stringify({ way, from: Math.round(from * 100) / 100, at: Date.now() }));
    } catch (e) {}
  }
  renderVals() {
    if (!this.first) this.first = this.arrive();
    return {
      way: (this.state.way || this.first.way) + (this.state.off ? ' off' : ''),
      from: this.state.way ? '12.90' : String(this.first.from),
      belt: (el) => {
        this.root = el;
      },
      screen: (el) => {
        this.box = el;
      },
      // Get started: One pushes hard and speeds off up the slope with its banners, and then Login opens.
      start: (e) => {
        if (this.going || this.calm.matches) return; // the second pass, or less motion: a plain link
        e.preventDefault();
        if (this.state.off) return;
        const link = e.currentTarget;
        this.setState({ off: true });
        const all = this.root.parentElement.getAnimations({ subtree: true }).filter((x) => /^ride/.test(x.animationName));
        // One and its three banners lead; the cords and the wheels follow them
        const lead = all.filter((x) => /-(one|flag\d)--/.test(x.animationName)),
          t0 = performance.now(),
          was = new Map();
        const push = (now) => {
          const s = (now - t0) / 1000;
          all.forEach((x) => {
            const p = x.effect.getComputedTiming().progress || 0;
            if (was.has(x) && p < was.get(x)) x.effect.target.style.visibility = 'hidden'; // gone round the far side: it stays away
            was.set(x, p);
            x.playbackRate = 1 + 11 * Math.min(1, s / 0.8) ** 2;
          });
          // Login opens when the last banner has left the screen: a rider is off the far side at 0.825 of its loop
          const here = lead.some((x) => x.effect.target.style.visibility !== 'hidden' && was.get(x) < 0.825);
          if (s < 0.9 || (here && s < 2.7)) {
            this.run = requestAnimationFrame(push);
            return;
          }
          all.forEach((x) => {
            x.effect.target.style.visibility = 'hidden';
          }); // nothing comes round while Login opens
          this.going = true;
          link.click();
          this.going = false;
          // Login takes over from here. Only if it did not open does One come round again, after a moment.
          this.again = setTimeout(() => {
            all.forEach((x) => {
              if (x.effect && x.effect.target) x.effect.target.style.visibility = '';
            });
            this.setState({ off: false, way: this.state.way === 'again' ? 'on' : 'again' });
          }, 1600);
        };
        this.run = requestAnimationFrame(push);
      },
      next: () => this.leave('next'),
      back: () => this.leave('back'),
    };
  }
}
