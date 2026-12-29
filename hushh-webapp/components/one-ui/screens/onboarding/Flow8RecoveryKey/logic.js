import Screen from '../../../lib/Screen';

export default class Flow8RecoveryKeyLogic extends Screen {
  state = { toast: '' };
  // a toast: it says one thing and leaves by itself
  tell(toast) {
    clearTimeout(this.later);
    this.setState({ toast });
    this.later = setTimeout(() => this.setState({ toast: '' }), 4000);
  }
  componentWillUnmount() {
    clearTimeout(this.later);
  }
  copy(e) {
    const key = e.currentTarget.closest('main').querySelector('[data-key]'),
      all = document.createRange(),
      pick = getSelection();
    all.selectNodeContents(key);
    const byHand = () => {
      pick.removeAllRanges();
      pick.addRange(all);
      const ok = document.execCommand('copy');
      if (ok) pick.removeAllRanges();
      this.tell(ok ? 'Recovery key copied.' : 'Select the key and copy it.');
    };
    if (navigator.clipboard && navigator.clipboard.writeText)
      navigator.clipboard.writeText(key.textContent).then(() => this.tell('Recovery key copied.'), byHand);
    else byHand();
  }
  renderVals() {
    return { toast: this.state.toast, copy: (e) => this.copy(e), load: () => this.tell('Recovery key downloaded.') }; // the app writes the file here
  }
}
