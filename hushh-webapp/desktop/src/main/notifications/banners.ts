// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, nativeImage, Notification } from "electron";
import type { NativeImage, NotificationConstructorOptions } from "electron";

import type { DesktopChatRead, DesktopPush } from "../../../../lib/desktop/notifications";
import type { Desktop } from "../desktop";
import type { Identity } from "./identity";
import type { InboxItem } from "./inbox";
import type { PageQuestions } from "./page-questions";

const CHATS = new Set(["direct_message", "location_circle_message"]);
const ENDED_SHARES = new Set(["location_share_revoked", "location_share_expired"]);
const EMERGENCY = "one_location_sms_emergency";
const AVATAR = /^data:image\/jpeg;base64,/;
const LONGEST_AVATAR = 1023;

type Data = Record<string, string>;
const chatOf = (data: Data) => (data.circle_id || data.conversation_id)!;
const bannerOf = (chat: string) => `chat:${chat}`;

/** What was read or shown of a chat, so that a late message does not come back. */
interface Seen {
  sequence: number;
  before: number;
  delivered: number;
  messages: Set<string>;
}

export class Banners {
  /** Also keeps the banners from being collected while they are on screen. */
  private readonly open = new Map<string, { banner: Notification; data: Data }>();
  private readonly chats = new Map<string, Seen>();
  private badgeVersion = 0;

  constructor(
    private readonly desktop: Desktop,
    private readonly identity: Identity,
    private readonly page: PageQuestions,
    private readonly icon: string,
  ) {}

  /** Offers a notification to the page first, like One's push worker does in a browser. */
  async present({ title, body, data }: InboxItem) {
    if (data.user_id && !this.identity.belongsTo(data.user_id)) return;
    const chat = CHATS.has(data.type!);
    const tag = chat ? bannerOf(chatOf(data)) : data.notification_tag!;
    if (chat) {
      if (data.recipient_key_id && data.recipient_key_id !== this.identity.current?.keyId) return;
      if (Number(data.chat_expires_at) < Date.now() / 1000 || this.wasSeen(data)) return;
      if (data.chat_badge_count !== undefined)
        this.setBadge(Number(data.chat_badge_count), Number(data.chat_badge_version) || 0);
    }
    if (ENDED_SHARES.has(data.type!)) this.close(`one-location-share:${data.grant_id}`);

    const message: DesktopPush = { type: "hushh:fcm_push_received", title, body, data };
    if (data.notification_presentation === "silent") {
      this.close(tag);
      await this.page.ask("push", message);
      return;
    }
    const inPage = await this.page.ask("push", message);
    if (chat) {
      if (this.wasSeen(data)) return; // The person read it in the meantime.
      const seen = this.seenOf(chatOf(data));
      seen.delivered = Math.max(seen.delivered, placeOf(data));
      seen.messages.add(data.message_id!);
    }
    // Unlike a browser tab, a visible window can sit behind other apps.
    if (inPage && this.desktop.window?.isFocused()) return;
    if (chat) return this.show(tag, this.chatBanner(data), data);
    const urgency = data.notification_profile === EMERGENCY ? "critical" : "normal";
    this.show(tag, { title, body, timeoutType: "never", urgency }, data);
  }

  read({ threadId, sequence, before, messageId, badgeCount, badgeVersion }: DesktopChatRead) {
    const seen = this.seenOf(threadId);
    seen.sequence = Math.max(seen.sequence, Number(sequence) || 0);
    seen.before = Math.max(seen.before, Number(before) || 0);
    if (messageId) seen.messages.add(messageId);
    if (badgeCount !== undefined) this.setBadge(Number(badgeCount), Number(badgeVersion) || 0);
    const data = this.open.get(bannerOf(threadId))?.data;
    if (!data) return;
    const at = Number(sequence === undefined ? data.chat_sent_at : data.chat_sequence);
    const limit = sequence ?? before;
    if (messageId === data.message_id || (at > 0 && limit !== undefined && at <= limit))
      this.close(bannerOf(threadId));
  }

  forget() {
    [...this.open.keys()].forEach((tag) => this.close(tag));
    this.chats.clear();
    this.badgeVersion = 0;
    app.setBadgeCount(0);
  }

  private chatBanner(data: Data): NotificationConstructorOptions {
    const preview = this.identity.openPreview(data);
    const from =
      data.type === "location_circle_message"
        ? this.identity.openPreview(data, "chat_identity")
        : preview;
    const sender = String(from?.sender || "New message").slice(0, 80);
    const group = String(from?.group || "").slice(0, 80);
    const text = Array.from(preview?.text || "You have a new message").slice(0, 160).join("");
    return {
      title: group || sender,
      body: group ? `${sender}: ${text}` : text,
      icon: avatarOf(from?.avatar) ?? this.icon,
    };
  }

  private show(tag: string, options: NotificationConstructorOptions, data: Data) {
    this.close(tag);
    const banner = new Notification({ icon: this.icon, ...options });
    this.open.set(tag, { banner, data });
    banner.on("close", () => {
      if (this.open.get(tag)?.banner === banner) this.open.delete(tag);
    });
    banner.on("click", () => {
      this.close(tag);
      this.desktop.show();
      void this.page.ask("push", { type: "hushh:fcm_notification_clicked", data }, true);
    });
    banner.show();
  }

  private close(tag: string) {
    const shown = this.open.get(tag);
    this.open.delete(tag);
    shown?.banner.close();
  }

  private setBadge(count: number, version: number) {
    if (!Number.isFinite(count) || count < 0 || version < this.badgeVersion) return;
    this.badgeVersion = version;
    app.setBadgeCount(Math.min(9999, count));
  }

  private seenOf(chat: string): Seen {
    let seen = this.chats.get(chat);
    if (!seen) {
      seen = { sequence: 0, before: 0, delivered: 0, messages: new Set() };
      this.chats.set(chat, seen);
    }
    return seen;
  }

  private wasSeen(data: Data) {
    const seen = this.seenOf(chatOf(data));
    if (seen.messages.has(data.message_id!)) return true;
    const at = placeOf(data);
    return at > 0 && (at <= (data.chat_sequence ? seen.sequence : seen.before) || at < seen.delivered);
  }
}

const placeOf = (data: Data) => Number(data.chat_sequence || data.chat_sent_at) || 0;

function avatarOf(avatar: unknown): NativeImage | null {
  if (typeof avatar !== "string" || avatar.length > LONGEST_AVATAR || !AVATAR.test(avatar))
    return null;
  return nativeImage.createFromDataURL(avatar);
}
