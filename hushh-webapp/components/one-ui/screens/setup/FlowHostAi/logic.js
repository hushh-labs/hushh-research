import Screen from '../../../lib/Screen';

export default class FlowHostAiLogic extends Screen {
  state = { ai: 'ours', key: '', open: false, asked: false };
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
    const s = this.state,
      mine = s.ai !== 'ours',
      short = mine && s.key.trim().length < 8,
      lack = s.asked && short;
    const names = { gemini: 'Gemini', openai: 'OpenAI', claude: 'Claude' };
    const out = {
      ours: mine ? 'field two' : 'field two on',
      oursOn: !mine,
      oursTab: 0,
      oursPick: () => this.setState({ ai: 'ours', key: '', asked: false }),
      mine,
      hint: 'Paste your ' + (s.ai === 'claude' ? 'Anthropic' : names[s.ai] || '') + ' key',
      key: s.key,
      open: s.open,
      kind: s.open ? 'text' : 'password',
      box: lack ? 'field lack' : 'field',
      says: lack ? 'Key needed' : '',
      saysLook: 'state miss',
      turn: (e) => this.turn(e),
      type: (e) => this.setState({ key: e.target.value }),
      see: () => this.setState({ open: !s.open }),
      // pressed too early: here is what is missing
      ask: (e) => {
        this.setState({ asked: true });
        e.currentTarget.closest('main').querySelector('.field input').focus();
      },
      ready: short ? 'no' : 'yes',
    };
    Object.keys(names).forEach((k, i) => {
      out[k] = s.ai === k ? 'sel' : '';
      out[k + 'On'] = s.ai === k;
      out[k + 'Tab'] = s.ai === k || (!mine && !i) ? 0 : -1;
      out[k + 'Pick'] = () => this.setState({ ai: k, key: '', asked: false });
    });
    return out;
  }
}
