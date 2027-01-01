import type { ConnectOutcome } from "@/lib/one/google-native-connect";

/** A saved login can still require verification on older Pods. */
export function googleAccessNeedsRecheck(outcome: ConnectOutcome): boolean {
  return outcome.ok && outcome.legacyCleanup === "unconfirmed";
}

export function googleAccessRecheckMessage(label: string): string {
  return `Refresh ${label} in Connectors to verify your Google access.`;
}
