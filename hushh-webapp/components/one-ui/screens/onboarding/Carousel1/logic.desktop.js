import Screen from '../../../lib/Screen';

export default class Carousel1DesktopLogic extends Screen {
  state = { off: false, way: null };
  componentDidMount() {
    // people who ask for less motion get a still picture
    this.calm = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.hush = () =>
      this.root && this.root.querySelectorAll('svg.line').forEach((s) => (this.calm.matches ? s.pauseAnimations?.() : s.unpauseAnimations?.()));
    if (this.calm.matches) this.hush();
    this.calm.addEventListener('change', this.hush);
    // drawn for a window 900 px high; a lower one gets the same picture, smaller, and a very big one the same picture, bigger
    // Use the size already measured for this paint. Reading clientWidth
    // immediately after mounting the artwork forces a synchronous layout.
    this.eye = new ResizeObserver(([entry]) => {
      if (!entry || !this.box) return;
      const { width: w, height: h } = entry.contentRect;
      this.box.style.setProperty('--k', Math.max(w / 2560, Math.min(1, h / 900), h / 1110).toFixed(4));
    });
    this.eye.observe(this.box);
  }
  componentWillUnmount() {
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
      next: () => this.leave('next'),
      back: () => this.leave('back'),
    };
  }
}
