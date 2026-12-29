import Screen from '../../../lib/Screen';

export default class Flow3PhoneCodeLogic extends Screen {
  state = { code: '', asked: false };
  renderVals() {
    const code = this.state.code,
      lack = this.state.asked && code.length < 6;
    const out = {
      code,
      ready: code.length === 6 ? 'yes' : 'no',
      type: (e) => this.setState({ code: e.target.value.replace(/\D/g, '').slice(0, 6) }),
      // pressed too early: here is what is missing
      ask: (e) => {
        this.setState({ asked: true });
        e.currentTarget.closest('main').querySelector('input').focus();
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
