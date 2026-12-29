import Screen from '../../../lib/Screen';

export default class FlowSetupNameLogic extends Screen {
  state = { pick: 'one', name: '' };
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
    const { pick, name } = this.state;
    const now = name ? 'own' : pick;
    const out = {
      name,
      count: name.length + ' of 16',
      box: (el) => {
        this.el = el;
      },
      type: (e) => this.setState({ name: e.target.value.slice(0, 16) }),
      turn: (e) => this.turn(e),
    };
    ['one', 'jack', 'max', 'own'].forEach((k) => {
      out[k] = now === k ? 'sel' : '';
      out[k + 'On'] = now === k;
      out[k + 'Tab'] = now === k ? 0 : -1;
      out[k + 'Pick'] = (e) => {
        this.setState({ pick: k, name: k === 'own' ? name : '' });
        if (k === 'own' && this.el && e.detail) this.el.focus();
      }; // a press goes on to the box, the arrow keys do not
    });
    return out;
  }
}
