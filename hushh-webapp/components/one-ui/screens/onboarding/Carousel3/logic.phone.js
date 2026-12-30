import Screen from '../../../lib/Screen';

export default class Carousel3PhoneLogic extends Screen {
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
    if (this.eye) this.eye.disconnect();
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
      next: () => this.leave('next'),
      back: () => this.leave('back'),
    };
  }
}
