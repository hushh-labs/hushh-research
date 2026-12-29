import Screen from '../../../lib/Screen';

export default class FlowNumberLinkedLogic extends Screen {
  state = { open: true, nod: false };
  // pressed too early: the key that comes first goes down once by itself
  ask(e) {
    clearTimeout(this.later);
    this.setState({ nod: true });
    this.later = setTimeout(() => this.setState({ nod: false }), 900);
    e.currentTarget.closest('main').querySelector('.cta.rose').focus();
  }
  componentWillUnmount() {
    clearTimeout(this.later);
  }
  renderVals() {
    return {
      open: this.state.open,
      shut: () => this.setState({ open: false }),
      first: this.state.nod ? 'nod' : 'first',
      ask: (e) => this.ask(e),
    };
  }
}
