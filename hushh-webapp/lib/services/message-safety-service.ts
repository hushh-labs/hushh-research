import { ApiService } from "@/lib/services/api-service";

type MessageSafetyInput = {
  kind: "direct" | "circle";
  threadId: string;
  messageId: string;
  token: string;
  action: "report" | "block";
  reason?: "spam" | "harassment" | "inappropriate" | "other";
};

export class MessageSafetyService {
  static async submit({ kind, threadId, messageId, token, action, reason }: MessageSafetyInput): Promise<void> {
    if (!token.trim() || !threadId || !messageId || (action === "report") !== Boolean(reason)) {
      throw new Error("Check the selected message and action.");
    }
    const thread = encodeURIComponent(threadId);
    const path = kind === "circle"
      ? `/api/one/circles/${thread}/chat/safety`
      : `/api/one/messages/conversations/${thread}/safety`;
    const report = action === "report";
    const failure = report
      ? "Report delivery is unconfirmed. Please wait before retrying."
      : "Could not confirm the block.";
    try {
      const response = await ApiService.apiFetch(path, {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ messageId, action, reason }),
      });
      if (!response.ok) throw new Error(failure);
      const receipt = await response.json();
      if (receipt?.[report ? "reported" : "blocked"] !== true) throw new Error(failure);
    } catch {
      throw new Error(failure);
    }
  }
}
