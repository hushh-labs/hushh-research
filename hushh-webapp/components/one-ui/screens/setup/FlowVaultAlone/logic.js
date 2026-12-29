import Screen from '../../../lib/Screen';

export default class FlowVaultAloneLogic extends Screen {
  state = { one: '', two: '', seeOne: false, seeTwo: false, pass: true, asked: false };
  renderVals() {
    const s = this.state;
    const short = s.one.length < 8,
      other = !short && s.one !== s.two;
    return {
      one: s.one,
      two: s.two,
      pass: s.pass,
      rail: s.pass ? 'rail' : 'rail off',
      ready: short || other ? 'no' : 'yes',
      // pressed too early: here is what is missing
      ask: (e) => {
        this.setState({ asked: true });
        e.currentTarget.closest('main').querySelectorAll('.field input')[short ? 0 : 1].focus();
      },
      oneSays: 'At least 8 characters',
      oneSaysLook: s.asked && short ? 'state miss' : 'state',
      oneBox: s.asked && short ? 'field lack' : 'field',
      twoSays: s.asked && other ? 'Not the same yet' : '',
      twoSaysLook: 'state miss',
      twoBox: s.asked && other ? 'field lack' : 'field',
      enter: (e) => {
        if (e.key === 'Enter' && e.target.matches('input')) {
          e.preventDefault();
          e.currentTarget
            .closest('main')
            .querySelector(short || other ? '.cta.wait' : '.cta.go')
            .click();
        }
      },
      stay: (e) => e.preventDefault(), // the cursor stays in the field when the eye is pressed
      oneSeen: s.seeOne,
      twoSeen: s.seeTwo,
      oneType: s.seeOne ? 'text' : 'password',
      twoType: s.seeTwo ? 'text' : 'password',
      oneSet: (e) => this.setState({ one: e.target.value }),
      twoSet: (e) => this.setState({ two: e.target.value }),
      oneSee: () => this.setState({ seeOne: !s.seeOne }),
      twoSee: () => this.setState({ seeTwo: !s.seeTwo }),
      flip: () => this.setState({ pass: !s.pass }),
    };
  }
}
