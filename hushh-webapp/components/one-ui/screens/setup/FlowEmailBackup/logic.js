import Screen from '../../../lib/Screen';

export default class FlowEmailBackupLogic extends Screen {
  state = { act: false, tips: false, news: false };
  renderVals() {
    const s = this.state;
    return {
      act: s.act,
      actRail: s.act ? 'rail' : 'rail off',
      actFlip: () => this.setState({ act: !s.act }),
      tips: s.tips,
      tipsRail: s.tips ? 'rail' : 'rail off',
      tipsFlip: () => this.setState({ tips: !s.tips }),
      news: s.news,
      newsRail: s.news ? 'rail' : 'rail off',
      newsFlip: () => this.setState({ news: !s.news }),
      ready: s.act || s.tips || s.news ? 'yes' : 'no',
      // pressed too early: here is what is missing
      ask: (e) => {
        e.currentTarget.closest('main').querySelector('[role=switch]').focus();
      },
    };
  }
}
