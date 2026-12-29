import Screen from '../../../lib/Screen';

export default class FlowSetupConnectLogic extends Screen {
  state = { mail: false, cal: false, card: false, people: false };
  renderVals() {
    const out = {};
    Object.keys(this.state).forEach((k) => {
      out[k] = this.state[k];
      out[k + 'No'] = !this.state[k];
      out[k + 'Flip'] = () => this.setState({ [k]: !this.state[k] });
    });
    return out;
  }
}
