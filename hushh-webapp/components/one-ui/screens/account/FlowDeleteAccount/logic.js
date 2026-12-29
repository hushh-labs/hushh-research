import Screen from '../../../lib/Screen';

export default class FlowDeleteAccountLogic extends Screen {
  state = { code: '', sure: false, asked: false };
  renderVals() {
    const { code, sure, asked } = this.state;
    const lack = asked && code.length < 6;
    const out = {
      code,
      sure,
      sureOn: sure ? 'check on' : asked && !lack ? 'check lack' : 'check',
      agree: () => this.setState({ sure: !sure }),
      ready: code.length === 6 && sure ? 'yes' : 'no',
      says: lack ? 'Enter 6 digits' : '6 digits',
      saysLook: lack ? 'state miss' : 'state',
      type: (e) => this.setState({ code: e.target.value.replace(/\D/g, '').slice(0, 6) }),
      // pressed too early: here is what is missing
      ask: (e) => {
        this.setState({ asked: true });
        e.currentTarget
          .closest('main')
          .querySelector(code.length < 6 ? 'input' : '[role=checkbox]')
          .focus();
      },
    };
    for (let i = 1; i <= 6; i++) {
      out['d' + i] = code[i - 1] || '';
      out['t' + i] = code.length === i - 1;
      out['c' + i] = code.length === i - 1 ? 'field on' : lack ? 'field lack' : 'field';
    }
    return out;
  }
}
