import Screen from '../../../lib/Screen';

export default class FlowHostYourCallLogic extends Screen {
  state = { said: '' };
  renderVals() {
    const said = this.state.said;
    return {
      say: {
        '': 'You see what they ask for before you answer.',
        yes: 'Shared for 24 hours. You can stop anytime.',
        no: 'Nothing was shared.',
      }[said],
      yes: said === 'yes' ? 'field on' : 'field',
      yesOn: said === 'yes',
      yesPick: () => this.setState({ said: 'yes' }),
      no: said === 'no' ? 'field on' : 'field',
      noOn: said === 'no',
      noPick: () => this.setState({ said: 'no' }),
    };
  }
}
