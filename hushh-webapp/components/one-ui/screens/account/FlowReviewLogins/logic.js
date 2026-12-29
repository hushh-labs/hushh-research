import Screen from '../../../lib/Screen';

export default class FlowReviewLoginsLogic extends Screen {
  state = { a: true, b: true, toast: '' };
  // a toast: it says one thing and leaves by itself
  tell(toast) {
    clearTimeout(this.later);
    this.setState({ toast });
    this.later = setTimeout(() => this.setState({ toast: '' }), 4000);
  }
  componentWillUnmount() {
    clearTimeout(this.later);
  }
  renderVals() {
    const { a, b, toast } = this.state;
    const n = (a ? 1 : 0) + (b ? 1 : 0);
    const out = (gone, says) => () => {
      this.setState(gone);
      this.tell(says);
    };
    return {
      a,
      b,
      none: n === 0,
      count: n + ' signed in',
      countLook: 'state',
      ready: n ? 'yes' : 'no',
      ask: () => {},
      toast,
      aOut: out({ a: false }, 'Chrome on Windows is signed out.'),
      bOut: out({ b: false }, 'Chrome on Windows is signed out.'),
      all: out({ a: false, b: false }, 'All browsers are signed out.'),
    };
  }
}
