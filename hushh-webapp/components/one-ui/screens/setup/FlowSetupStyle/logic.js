import Screen from '../../../lib/Screen';

export default class FlowSetupStyleLogic extends Screen {
  state = { style: 'warm', note: '' };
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
    const says = {
      warm: [
        'Warm and balanced',
        'Natural, friendly, and easy to scan.',
        'Good morning, Aarav. You have two meetings today, and lunch is free.',
      ],
      direct: ['Direct and concise', 'Bottom line first, zero fluff.', 'Two meetings. Lunch is free.'],
      deep: [
        'Deep and thorough',
        'Clear headings and full reasoning.',
        'Two meetings today, at 10:30 and 3:00. Lunch is free, so I kept 1:00 open for you.',
      ],
      own: ['Custom style', 'Write your own tone and rules.', ''],
    };
    const [title, sub, line] = says[s.style],
      own = s.style === 'own';
    const out = {
      title,
      sub,
      line,
      shows: !own,
      writes: own,
      note: s.note,
      write: (e) => this.setState({ note: e.target.value }),
      turn: (e) => this.turn(e),
    };
    Object.keys(says).forEach((k) => {
      out[k] = s.style === k ? 'sel' : '';
      out[k + 'On'] = s.style === k;
      out[k + 'Tab'] = s.style === k ? 0 : -1;
      out[k + 'Pick'] = () => this.setState({ style: k });
    });
    return out;
  }
}
