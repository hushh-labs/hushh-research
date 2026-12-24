import type { DirectMessage, DirectMessageAttachment } from "@/lib/services/direct-messages-service";
import { directMessagePlainText } from "@/components/direct-messages/direct-message-shared-content";

export type SharedMediaItem = {
  id: string;
  messageId: string;
  createdAt: string;
  senderIsViewer: boolean;
  attachment: DirectMessageAttachment;
  caption: string | null;
};

export type SharedLinkItem = {
  id: string;
  messageId: string;
  createdAt: string;
  senderIsViewer: boolean;
  url: string;
  host: string;
  displayUrl: string;
  snippet: string;
};

export type SharedDocItem = {
  id: string;
  messageId: string;
  createdAt: string;
  senderIsViewer: boolean;
  name: string;
  mimeType: string;
  size: number | null;
  attachment: DirectMessageAttachment;
};

export type ThreadMediaLinksDocs = {
  media: SharedMediaItem[];
  links: SharedLinkItem[];
  docs: SharedDocItem[];
};

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

function sanitizeSafeHttpUrl(raw: string): { url: string; host: string; displayUrl: string } | null {
  const cleaned = raw.trim().replace(TRAILING_PUNCTUATION, "");
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.replace(/^www\./i, "");
    if (!host) return null;
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    const displayUrl = `${host}${path}${parsed.search}`.slice(0, 120);
    return { url: parsed.toString(), host, displayUrl };
  } catch {
    return null;
  }
}

export function extractUrlsFromText(text: string): Array<{ url: string; host: string; displayUrl: string }> {
  const seen = new Set<string>();
  const results: Array<{ url: string; host: string; displayUrl: string }> = [];
  const matches = text.match(URL_PATTERN) ?? [];
  for (const match of matches) {
    const safe = sanitizeSafeHttpUrl(match);
    if (!safe || seen.has(safe.url)) continue;
    seen.add(safe.url);
    results.push(safe);
  }
  return results;
}

export function formatAttachmentBytes(size: number | null | undefined): string {
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Partition non-deleted messages in a direct-message thread into WhatsApp-style
 * Media (photos, videos, voice/audio), Links (safe http/https URLs), and Docs (files).
 * Returned newest-first so recent shared items appear at the top.
 */
export function extractThreadMediaLinksDocs(
  messages: readonly DirectMessage[],
): ThreadMediaLinksDocs {
  const media: SharedMediaItem[] = [];
  const links: SharedLinkItem[] = [];
  const docs: SharedDocItem[] = [];

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.deletedForEveryoneAt) continue;

    const plainText = directMessagePlainText(message.content);
    const trimmedText = plainText?.trim() || null;

    const attachment = message.attachment ?? null;
    if (attachment) {
      if (attachment.kind === "photo" || attachment.kind === "video" || attachment.kind === "audio") {
        media.push({
          id: `${message.id}:media`,
          messageId: message.id,
          createdAt: message.createdAt,
          senderIsViewer: message.senderIsViewer,
          attachment,
          caption: trimmedText,
        });
      } else if (attachment.kind === "document") {
        docs.push({
          id: `${message.id}:doc`,
          messageId: message.id,
          createdAt: message.createdAt,
          senderIsViewer: message.senderIsViewer,
          name: attachment.name || "Document",
          mimeType: attachment.mimeType || "application/octet-stream",
          size: typeof attachment.size === "number" ? attachment.size : null,
          attachment,
        });
      }
    }

    if (trimmedText) {
      const extracted = extractUrlsFromText(trimmedText);
      for (const item of extracted) {
        links.push({
          id: `${message.id}:link:${item.url}`,
          messageId: message.id,
          createdAt: message.createdAt,
          senderIsViewer: message.senderIsViewer,
          url: item.url,
          host: item.host,
          displayUrl: item.displayUrl,
          snippet: trimmedText.slice(0, 140),
        });
      }
    }
  }

  return { media, links, docs };
}
