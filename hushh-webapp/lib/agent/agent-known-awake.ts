import { hasRecentAwakeVerdict } from "@/lib/feed/use-proactive-agent-wake";
import { hasRecentAgentAnswer } from "@/lib/services/pod-chat-turn-transport";

/**
 * True when there is evidence that the owner's agent is up: it answered a turn,
 * or answered a wake with "awake", a moment ago. A slow first byte then is an
 * ordinary wait, never "Starting your agent".
 */
export function isAgentKnownAwake(now = Date.now()): boolean {
  return hasRecentAgentAnswer(now) || hasRecentAwakeVerdict(now);
}
