import { Component } from 'react';

/**
 * The base of every screen. It is a normal React class component with one small addition: after setState,
 * `this.state` already holds the new values. The design was made and tested with that behaviour, and the
 * logic of some screens counts on it.
 */
export default class Screen extends Component {
  setState(patch, done) {
    const next = { ...this.state, ...(typeof patch === 'function' ? patch(this.state, this.props) : patch) };
    super.setState(next, done);
    this.state = next; // eslint-disable-line react/no-direct-mutation-state
  }
  /** What the markup reads: words, flags and handlers. Connect real data here. */
  renderVals() {
    return {};
  }
}
