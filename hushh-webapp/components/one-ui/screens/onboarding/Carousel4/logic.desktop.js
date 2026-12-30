import Screen from '../../../lib/Screen';

export default class Carousel4DesktopLogic extends Screen {
  state = { off: false, way: null };
  componentDidMount() {
    // people who ask for less motion get a still picture
    this.calm = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.hush = () =>
      this.root && this.root.querySelectorAll('svg.line').forEach((s) => (this.calm.matches ? s.pauseAnimations?.() : s.unpauseAnimations?.()));
    this.hush();
    this.calm.addEventListener('change', this.hush);
    // drawn for a window 900 px high; a lower one gets the same picture, smaller, and a very big one the same picture, bigger
    this.size = () => {
      if (!this.box) return;
      const w = this.box.clientWidth,
        h = this.box.clientHeight;
      this.box.style.setProperty('--k', Math.max(w / 2560, Math.min(1, h / 900), h / 1110).toFixed(4));
    };
    this.size();
    this.eye = new ResizeObserver(this.size);
    this.eye.observe(this.box);
  }
  componentWillUnmount() {
    cancelAnimationFrame(this.run);
    if (this.eye) this.eye.disconnect();
    clearTimeout(this.t);
    if (this.calm) this.calm.removeEventListener('change', this.hush);
  }
  arrive() {
    // the ride goes on from where the last screen left it
    let o = { way: 'on', from: 17.04 };
    try {
      const r = JSON.parse(sessionStorage.getItem('one-ride') || 'null');
      sessionStorage.removeItem('one-ride');
      if (r && Date.now() - r.at < 2500 && r.from > 7.7 && r.from < 33.3) o = { way: r.way, from: r.from };
    } catch (e) {}
    return o;
  }
  leave(way) {
    try {
      const a = this.root.getAnimations()[0];
      const from = (a.currentTime / 1000 + this.first.from) % 41;
      sessionStorage.setItem('one-ride', JSON.stringify({ way, from: Math.round(from * 100) / 100, at: Date.now() }));
    } catch (e) {}
  }
  renderVals() {
    if (!this.first) this.first = this.arrive();
    return {
      way: (this.state.way || this.first.way) + (this.state.off ? ' off' : ''),
      from: this.state.way ? '17.04' : String(this.first.from),
      belt: (el) => {
        this.root = el;
      },
      screen: (el) => {
        this.box = el;
      },
      // Get started: One speeds off to the right with its banners, and then Login opens.
      start: (e) => {
        if (this.going || this.calm.matches) return; // the second pass, or less motion: a plain link
        e.preventDefault();
        if (this.state.off) return;
        const link = e.currentTarget;
        this.setState({ off: true });
        const t0 = performance.now();
        // One and its banners still on the screen (the spare sets that keep the loop whole do not count while unseen)
        const here = () => {
          const box = this.box.getBoundingClientRect();
          return Array.prototype.some.call(this.root.querySelectorAll('.bump, .cloth'), (el) => {
            const set = el.closest('.behind, .ahead');
            if (set && (set.classList.contains('behind') || getComputedStyle(set).opacity === '0')) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom;
          });
        };
        const wait = (now) => {
          const s = (now - t0) / 1000;
          if (s < 0.6 || (s < 1.7 && here())) {
            this.run = requestAnimationFrame(wait);
            return;
          }
          this.going = true;
          link.click();
          this.going = false;
          // Login takes over from here. Only if it did not open does One come round again, after a moment.
          this.t = setTimeout(() => this.setState({ off: false, way: this.state.way === 'again' ? 'on' : 'again' }), 1600);
        };
        this.run = requestAnimationFrame(wait);
      },
      next: () => this.leave('next'),
      back: () => this.leave('back'),
    };
  }
}
