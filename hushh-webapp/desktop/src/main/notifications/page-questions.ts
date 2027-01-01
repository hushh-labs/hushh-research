// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { WebContents } from "electron";

import type { DesktopEvents } from "../../../../lib/desktop/calls";
import type { DesktopPageQuestions } from "../../../../lib/desktop/notifications";
import type { Desktop } from "../desktop";

/** The same wait as in One's push worker, public/firebase-messaging-sw.js. */
const ANSWERS_WITHIN = 750;
const KEPT_FOR = 60_000;

type Channel = keyof DesktopPageQuestions;
type Message<Name extends Channel> = DesktopPageQuestions[Name]["message"];

/** Offers a message to One's page and hears whether the page has shown it. */
export class PageQuestions {
  private readonly listening = new Set<Channel>();
  private readonly waiting = new Map<number, (shown: boolean) => void>();
  private kept: { channel: Channel; until: number; ask: () => void }[] = [];
  private last = 0;

  constructor(private readonly desktop: Desktop) {
    desktop.answer("notifications:shown", (id, shown) =>
      this.waiting.get(id as number)?.(shown === true),
    );
    desktop.answer("notifications:listen", (channel, on) => {
      if (channel !== "push" && channel !== "call") return;
      if (!on) return void this.listening.delete(channel);
      this.listening.add(channel);
      const ready = this.kept.filter((one) => one.channel === channel && one.until > Date.now());
      this.kept = this.kept.filter((one) => one.channel !== channel);
      ready.forEach(({ ask }) => ask());
    });
  }

  /** A page that loads again has to say again what it listens to. */
  watch(page: WebContents) {
    page.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) this.listening.clear();
    });
  }

  /** `keep` holds the message for a page that is still loading. */
  ask<Name extends Channel>(channel: Name, message: Message<Name>, keep = false): Promise<boolean> {
    if (!this.listening.has(channel)) {
      const ask = () => void this.ask(channel, message);
      if (keep) this.kept.push({ channel, until: Date.now() + KEPT_FOR, ask });
      return Promise.resolve(false);
    }
    const id = ++this.last;
    return new Promise((resolve) => {
      const answer = (shown: boolean) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(shown);
      };
      const timer = setTimeout(() => answer(false), ANSWERS_WITHIN);
      this.waiting.set(id, answer);
      const question = { id, message } as DesktopEvents[`notifications:${Name}`];
      this.desktop.tell(`notifications:${channel}`, question);
    });
  }

  forget() {
    this.kept = [];
  }
}
