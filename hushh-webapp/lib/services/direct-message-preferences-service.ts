import { ApiService } from "@/lib/services/api-service";

export type MessageNotificationPreference = {
  conversationId: string;
  muted: boolean;
  favorite?: boolean;
  pinnedAt?: string | null;
  archivedAt?: string | null;
};

/** Read the participant API, never a device-global Settings or draft cache. */
export class DirectMessagePreferencesService {
  private static async request(input: {
    idToken: string;
    conversationId: string;
    muted?: boolean;
    favorite?: boolean;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<MessageNotificationPreference> {
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(input.conversationId)}/preferences`,
      {
        method: input.muted === undefined && input.favorite === undefined ? "GET" : "PATCH",
        headers: { Authorization: `Bearer ${input.idToken}`, "Content-Type": "application/json" },
        cache: "no-store",
        signal: input.signal,
        isEffectCurrent: input.isCurrent,
        ...(input.muted !== undefined ? { body: JSON.stringify({ muted: input.muted }) }
          : input.favorite !== undefined ? { body: JSON.stringify({ favorite: input.favorite }) } : {}),
      },
    );
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok || !payload || typeof payload !== "object"
        || !("conversationId" in payload) || payload.conversationId !== input.conversationId
        || !("muted" in payload) || typeof payload.muted !== "boolean") {
      throw new Error("Chat notifications could not be confirmed. Try again.");
    }
    const favorite = "favorite" in payload && typeof payload.favorite === "boolean" ? payload.favorite : undefined;
    if (input.favorite !== undefined && favorite === undefined) {
      throw new Error("Chat favorites could not be confirmed. Try again.");
    }
    const hasPinnedAt = "pinnedAt" in payload && (typeof payload.pinnedAt === "string" || payload.pinnedAt === null);
    const hasArchivedAt = "archivedAt" in payload && (typeof payload.archivedAt === "string" || payload.archivedAt === null);
    return {
      conversationId: input.conversationId,
      muted: payload.muted,
      ...(favorite === undefined ? {} : { favorite }),
      ...(hasPinnedAt ? { pinnedAt: (payload as { pinnedAt: string | null }).pinnedAt } : {}),
      ...(hasArchivedAt ? { archivedAt: (payload as { archivedAt: string | null }).archivedAt } : {}),
    };
  }

  static get(input: { idToken: string; conversationId: string; signal?: AbortSignal; isCurrent?: () => boolean }) {
    return this.request(input);
  }

  static setMuted(input: { idToken: string; conversationId: string; muted: boolean; signal?: AbortSignal; isCurrent?: () => boolean }) {
    return this.request(input);
  }

  static setFavorite(input: { idToken: string; conversationId: string; favorite: boolean; signal?: AbortSignal; isCurrent?: () => boolean }) {
    return this.request(input);
  }
}
