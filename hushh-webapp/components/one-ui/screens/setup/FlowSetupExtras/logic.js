import Screen from '../../../lib/Screen';

export default class FlowSetupExtrasLogic extends Screen {
  state = { mail: false, info: false };
  renderVals() {
    const s = this.state;
    return {
      mail: s.mail,
      mailRail: s.mail ? 'rail' : 'rail off',
      mailFlip: () => this.setState({ mail: !s.mail }),
      info: s.info,
      infoRail: s.info ? 'rail' : 'rail off',
      infoFlip: () => this.setState({ info: !s.info }),
    };
  }
}
