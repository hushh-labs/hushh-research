import { ApiService } from "@/lib/services/api-service";

export type MessageNotificationPreference = { conversationId: string; muted: boolean };

/** Read the participant API, never a device-global Settings or draft cache. */
export class DirectMessagePreferencesService {
  private static async request(input: {
    idToken: string;
    conversationId: string;
    muted?: boolean;
    signal?: AbortSignal;
    isCurrent?: () => boolean;
  }): Promise<MessageNotificationPreference> {
    const response = await ApiService.apiFetch(
      `/api/one/messages/conversations/${encodeURIComponent(input.conversationId)}/preferences`,
      {
        method: input.muted === undefined ? "GET" : "PATCH",
        headers: { Authorization: `Bearer ${input.idToken}`, "Content-Type": "application/json" },
        cache: "no-store",
        signal: input.signal,
        isEffectCurrent: input.isCurrent,
        ...(input.muted === undefined ? {} : { body: JSON.stringify({ muted: input.muted }) }),
      },
    );
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok || !payload || typeof payload !== "object"
        || !("conversationId" in payload) || payload.conversationId !== input.conversationId
        || !("muted" in payload) || typeof payload.muted !== "boolean") {
      throw new Error("Chat notifications could not be confirmed. Try again.");
    }
    return { conversationId: input.conversationId, muted: payload.muted };
  }

  static get(input: { idToken: string; conversationId: string; signal?: AbortSignal; isCurrent?: () => boolean }) {
    return this.request(input);
  }

  static setMuted(input: { idToken: string; conversationId: string; muted: boolean; signal?: AbortSignal; isCurrent?: () => boolean }) {
    return this.request(input);
  }
}
