export const CIRCLE_CHAT_CHANGED = "hushh:circle-chat-changed";
export function dispatchCircleChatChanged(userId: string, circleId: string, flags?: {
  messagesChanged?: boolean;
  reactionsChanged?: boolean;
  membershipChanged?: boolean;
}): void {
  window.dispatchEvent(new CustomEvent(CIRCLE_CHAT_CHANGED, { detail: { userId, circleId, ...flags } }));
}
