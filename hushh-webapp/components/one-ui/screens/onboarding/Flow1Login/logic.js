import Screen from '../../../lib/Screen';

export default class Flow1LoginLogic extends Screen {
  handleBack = (e) => {
    if (!this.props.onBack) return;
    e.preventDefault();
    if (this.props.busy) return;
    this.props.onBack();
  };

  handleGoogle = (e) => {
    if (!this.props.onGoogle) return;
    e.preventDefault();
    if (this.props.busy) return;
    this.props.onGoogle();
  };

  handleMicrosoft = (e) => {
    if (!this.props.onMicrosoft) return;
    e.preventDefault();
    if (this.props.busy) return;
    this.props.onMicrosoft();
  };

  handleApple = (e) => {
    if (!this.props.onApple) return;
    e.preventDefault();
    if (this.props.busy) return;
    this.props.onApple();
  };

  handleTerms = (e) => {
    if (!this.props.onTerms || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    this.props.onTerms();
  };

  handlePrivacy = (e) => {
    if (!this.props.onPrivacy || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    this.props.onPrivacy();
  };

  handleClearRecovery = (e) => {
    if (!this.props.onClearRecovery) return;
    e.preventDefault();
    if (this.props.busy) return;
    this.props.onClearRecovery();
  };

  renderVals() {
    return {
      busy: Boolean(this.props.busy),
      microsoftOffered: this.props.microsoftOffered !== false,
      termsHref: this.props.termsHref || '#terms',
      privacyHref: this.props.privacyHref || '#privacy',
      signInDestination: this.props.signInDestination || null,
      notice: this.props.notice || null,
      recoveryMessage: this.props.recoveryMessage || null,
      recoveryProvider: this.props.recoveryProvider || null,
      attentionRequired: Boolean(this.props.attentionRequired),
      initialContacts: this.props.initialContacts || null,
      browserHandoff: this.props.browserHandoff || null,
      ssoSlot: this.props.ssoSlot || null,
      emailSlot: this.props.emailSlot || null,
      emailExpanded: Boolean(this.props.emailExpanded),
      reviewerSlot: this.props.reviewerSlot || null,
    };
  }
}
