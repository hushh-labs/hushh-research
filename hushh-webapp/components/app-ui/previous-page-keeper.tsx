"use client";

import { Component } from "react";
import { clearKeptPages, keepPage, pageArrived } from "@/lib/navigation/page-slide";
import { keepTopBar } from "@/lib/navigation/top-bar-travel";

type Props = { pathname: string; search: string; owner: string | null };

/**
 * Remembers the page a person just left, so Back can show it under the page
 * they are leaving. React has already let go of that DOM: it has no effects,
 * handlers or requests, and it is dropped the moment the owner is not admitted.
 *
 * The commit phase is the only time the outgoing page is both complete and
 * about to go, which is why this is a class: a snapshot, then what was removed.
 */
export class PreviousPageKeeper extends Component<Props> {
  private watch: MutationObserver | null = null;

  override getSnapshotBeforeUpdate(previous: Props) {
    const left = previous.pathname !== this.props.pathname && previous.owner && previous.owner === this.props.owner;
    if (left) keepTopBar(previous.pathname);
    const stage = left ? document.querySelector<HTMLElement>("[data-app-route-stage]") : null;
    if (!stage) return null;
    this.watch = new MutationObserver(() => undefined);
    this.watch.observe(stage, { childList: true, subtree: true });
    return stage.querySelector<HTMLElement>('[data-app-scroll-root="true"]')?.scrollTop ?? 0;
  }

  override componentDidUpdate(previous: Props, _state: unknown, scrollTop: number | null) {
    const removed = this.watch?.takeRecords() ?? [];
    this.watch?.disconnect();
    this.watch = null;
    if (previous.owner !== this.props.owner) clearKeptPages();
    if (previous.pathname === this.props.pathname) return;
    if (scrollTop !== null) keepPage(previous.pathname, previous.search, removed, scrollTop);
    pageArrived(this.props.pathname);
  }

  override componentWillUnmount() {
    this.watch?.disconnect();
    clearKeptPages();
  }

  override render() { return null; }
}
