import type { OpenChatMessage } from "@/components/connect/circles/circle-chat-message";

export type CircleSharedMediaItem = {
  id: string;
  messageId: string;
  createdAt: string;
  senderName: string | null;
  senderUserId: string;
  name: string;
  kind: "photo" | "video";
};

export type CircleSharedLinkItem = {
  id: string;
  messageId: string;
  createdAt: string;
  senderName: string | null;
  senderUserId: string;
  url: string;
  host: string;
  displayUrl: string;
};

export type CircleSharedDocItem = {
  id: string;
  messageId: string;
  createdAt: string;
  senderName: string | null;
  senderUserId: string;
  name: string;
  mimeType: string;
};

export type CircleThreadMediaLinksDocs = {
  media: CircleSharedMediaItem[];
  links: CircleSharedLinkItem[];
  docs: CircleSharedDocItem[];
};

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

function sanitizeSafeUrl(raw: string): { url: string; host: string; displayUrl: string } | null {
  const cleaned = raw.trim().replace(TRAILING_PUNCTUATION, "");
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.replace(/^www\./i, "");
    if (!host) return null;
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return {
      url: parsed.toString(),
      host,
      displayUrl: `${host}${path}${parsed.search}`.slice(0, 120),
    };
  } catch {
    return null;
  }
}

export function extractCircleThreadMediaLinksDocs(
  messages: readonly OpenChatMessage[],
): CircleThreadMediaLinksDocs {
  const media: CircleSharedMediaItem[] = [];
  const links: CircleSharedLinkItem[] = [];
  const docs: CircleSharedDocItem[] = [];

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.deletedForEveryoneAt || message.failed || !message.content) continue;

    const attachment = message.content.attachment;
    const image = message.content.image ?? (attachment?.kind === "photo" ? attachment : null);
    if (image) {
      media.push({
        id: `${message.id}:photo`,
        messageId: message.id,
        createdAt: message.createdAt,
        senderName: message.senderName ?? null,
        senderUserId: message.senderUserId,
        name: image.name || "Photo",
        kind: "photo",
      });
    } else if (attachment?.kind === "video") {
      media.push({
        id: `${message.id}:video`,
        messageId: message.id,
        createdAt: message.createdAt,
        senderName: message.senderName ?? null,
        senderUserId: message.senderUserId,
        name: attachment.name || "Video",
        kind: "video",
      });
    } else if (attachment?.kind === "document") {
      docs.push({
        id: `${message.id}:doc`,
        messageId: message.id,
        createdAt: message.createdAt,
        senderName: message.senderName ?? null,
        senderUserId: message.senderUserId,
        name: attachment.name || "Document",
        mimeType: attachment.type || "application/octet-stream",
      });
    }

    const text = message.content.text?.trim();
    if (text) {
      const seen = new Set<string>();
      for (const match of text.match(URL_PATTERN) ?? []) {
        const safe = sanitizeSafeUrl(match);
        if (!safe || seen.has(safe.url)) continue;
        seen.add(safe.url);
        links.push({
          id: `${message.id}:link:${safe.url}`,
          messageId: message.id,
          createdAt: message.createdAt,
          senderName: message.senderName ?? null,
          senderUserId: message.senderUserId,
          url: safe.url,
          host: safe.host,
          displayUrl: safe.displayUrl,
        });
      }
    }
  }

  return { media, links, docs };
}
