"use client";

import { Component, createContext, createRef, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { SwipeViews } from "@hushh/morphy/ui/swipe-views";

import { VoiceSurfaceActivityBoundary } from "@/lib/finance/actions/voice-surface-activity";
import { mailTab, mailTabs, placeLabel, type MailPlace, type MailTab } from "@/lib/mail/mail-inbox-sections";
import { useTopShellTabSwipeState } from "@/lib/navigation/top-shell-tab-swipe-progress";
import { getAppScrollRoot } from "@/lib/navigation/use-scroll-reset";

import type { GmailDeepLinkWorkspace } from "@/lib/navigation/routes";
import styles from "./mail-workspace.module.css";

/**
 * Everywhere Mail can be. `kyc` names the KYC request-and-review screen, which is its own route and is
 * never offered here.
 */
export type GmailWorkspace = MailPlace | "kyc";

/** What the Mail screen shows for a link; `kyc` is its own screen. */
export function gmailWorkspaceView(workspace: GmailDeepLinkWorkspace): MailPlace {
  return workspace === "kyc" ? "overview" : workspace;
}

/** The tab a value belongs to. */
export const gmailWorkspaceTab = (workspace: GmailWorkspace): MailTab => mailTab(gmailWorkspaceView(workspace));

/** Places beside the pages for what must not slide or go quiet with them: the tabs, and Compose on a phone. */
export const MailStill = createContext<{ tabs: HTMLElement; compose: HTMLElement } | null>(null);

const PAGES = mailTabs.map(({ value }) => ({ value, label: placeLabel(value) }));

/**
 * Mail's three pages, swiped like the tabs of every other screen. Only the page that is open is live: one
 * list of email, or the Overview and Follow-ups, which are one panel because they show parts of the same
 * check. That panel stays mounted and moves between its two pages, so going back shows it as it was.
 *
 * A page that is not open is empty until it moves into view. Then it shows a still copy of how it was left,
 * or rows on their way if it was never opened, and the live page takes over when it is chosen.
 */
export function MailPlaces({ value, mail, onPlace, copies = null, children }: {
  value: GmailWorkspace;
  /** The tabs, search and the list that is open. */
  mail: ReactNode;
  /** A swipe opened another tab. */
  onPlace: (place: MailTab) => void;
  /** Whose mail this is. Still copies are kept while it stays the same, and never without it. */
  copies?: string | null;
  children: ReactNode;
}) {
  const tab = gmailWorkspaceTab(value);
  const page = PAGES.findIndex((option) => option.value === tab);
  const open = tab !== "inbox";
  // Made once and moved, so nothing in them is built again. There is no mail to draw before the browser has the page.
  const [parts] = useState(() => {
    if (typeof document === "undefined") return null;
    const part = () => document.createElement("div");
    const still = { tabs: part(), compose: part() };
    still.compose.className = "contents";
    return { brief: part(), lists: part(), still };
  });
  const above = useRef<HTMLDivElement>(null), beside = useRef<HTMLDivElement>(null);
  const pages = useRef<(HTMLDivElement | null)[]>([]);
  const moving = useTopShellTabSwipeState("gmail-workspace").pagerOwned;
  useLayoutEffect(() => {
    if (!parts) return;
    above.current?.append(parts.still.tabs);
    beside.current?.append(parts.still.compose);
    pages.current[1]?.append(parts.lists);
  }, [parts]);
  useLayoutEffect(() => {
    if (parts && open) pages.current[page]?.append(parts.brief);
  }, [parts, open, page]);
  return (
    <MailStill.Provider value={parts?.still ?? null}>
    <div className={styles.places}>
      <div ref={above} />
      <SwipeViews tabSetId="gmail-workspace" options={PAGES} activeValue={tab} onSelectionChange={(next) => onPlace(next as MailTab)}
        panelInset="page" viewportMinHeight="fill" heightMode="active" holdHeightDuringTransition={false}>
        {PAGES.map((option, index) => (
          <div key={option.value} className={styles.page}>
            <div ref={(node) => { pages.current[index] = node; }} />
            <MailPageCopy page={pages} index={index} live={index === page} shown={moving && index !== page} owner={copies} />
          </div>
        ))}
      </SwipeViews>
      {parts ? createPortal(mail, parts.lists) : null}
      {parts ? createPortal(
        <VoiceSurfaceActivityBoundary active={open}>
          <section hidden={!open} aria-label={placeLabel(value === "followups" ? value : "overview")} className={`space-y-4 ${styles.place}`}>
            {children}
          </section>
        </VoiceSurfaceActivityBoundary>, parts.brief) : null}
      <div ref={beside} className="contents" />
    </div>
    </MailStill.Provider>
  );
}

type PageCopy = { page: RefObject<(HTMLDivElement | null)[]>; index: number; live: boolean; shown: boolean; owner: string | null };

/** What a page looked like when it was left. Taken just before the page changes, which only a class can see. */
class MailPageCopy extends Component<PageCopy> {
  private place = createRef<HTMLDivElement>();
  private copy: { node: HTMLElement; owner: string; top: number } | null = null;

  getSnapshotBeforeUpdate(before: PageCopy) {
    const { page, index, live, owner } = this.props;
    const source = page.current[index];
    if (before.live && !live && owner && owner === before.owner && source) {
      const node = source.cloneNode(true) as HTMLElement;
      for (const part of node.querySelectorAll("[id], [name], [data-testid], [data-voice-control-id]"))
        for (const name of ["id", "name", "data-testid", "data-voice-control-id"]) part.removeAttribute(name);
      this.copy = { node, owner, top: getAppScrollRoot()?.scrollTop ?? 0 };
    }
    return null;
  }

  componentDidUpdate() {
    const { live, owner, shown } = this.props;
    // Another mailbox, a locked vault, or the page itself again: the copy is gone.
    if (this.copy && (live || this.copy.owner !== owner)) this.copy = null;
    const place = this.place.current;
    if (!place) return;
    const copy = shown ? this.copy : null;
    if (!copy) return place.replaceChildren();
    if (copy.node.parentNode !== place) place.replaceChildren(copy.node);
    // The screen has one scroll, which the other page may have moved. The copy stays where the eye left it.
    queueMicrotask(() => { place.style.transform = `translateY(${(getAppScrollRoot()?.scrollTop ?? 0) - copy.top}px)`; });
  }

  componentWillUnmount() {
    this.copy = null;
  }

  render() {
    const { shown } = this.props;
    return (
      <div aria-hidden="true" inert hidden={!shown} className={styles.copy}>
        <div ref={this.place} />
        {shown ? <MailPageWaiting /> : null}
      </div>
    );
  }
}

/** Shown under an empty copy: a page that was never opened. */
const MailPageWaiting = () => <div className={styles.waiting}>{Array.from({ length: 8 }, (_, row) => <span key={row} />)}</div>;
