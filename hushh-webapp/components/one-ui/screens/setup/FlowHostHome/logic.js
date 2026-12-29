import Screen from '../../../lib/Screen';

export default class FlowHostHomeLogic extends Screen {
  state = { bg: true, theme: 'light' };
  // the arrow keys move the choice, as in every group of radio buttons
  turn(e) {
    if (!/^Arrow/.test(e.key)) return;
    e.preventDefault();
    const all = Array.from(e.currentTarget.querySelectorAll('[role=radio]'));
    const at = all.indexOf(document.activeElement);
    const next = all[(at + (/Down|Right/.test(e.key) ? 1 : all.length - 1)) % all.length];
    next.focus();
    next.click();
  }
  renderVals() {
    const s = this.state;
    const out = { bg: s.bg, bgRail: s.bg ? 'rail' : 'rail off', bgFlip: () => this.setState({ bg: !s.bg }), turn: (e) => this.turn(e) };
    ['light', 'auto', 'dark'].forEach((k) => {
      out[k] = s.theme === k ? 'sel' : '';
      out[k + 'On'] = s.theme === k;
      out[k + 'Tab'] = s.theme === k ? 0 : -1;
      out[k + 'Pick'] = () => this.setState({ theme: k });
    });
    return out;
  }
}
