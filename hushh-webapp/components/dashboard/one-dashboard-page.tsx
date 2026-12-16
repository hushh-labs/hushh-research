import { preload } from "react-dom";
import { WALLET_HERO_SRC } from "@/lib/wallet/wallet-artwork";
import { NativeOneDashboard } from "@/components/dashboard/native-one-dashboard";
import type { IdentityVerificationStatus } from "@/lib/services/identity-verification-service";
import { type CapabilityStatus } from "@/lib/services/capability-setup-state-service";

export function OneDashboardPage({
  capabilityStatusById = {},
  displayName,
  userId,
  messagesUnreadCount,
  identityVerificationStatus,
}: {
  displayName?: string | null;
  capabilityStatusById?: Record<string, CapabilityStatus>;
  userId?: string | null;
  messagesUnreadCount?: number | null;
  identityVerificationStatus?: IdentityVerificationStatus | null;
}) {
  // Warm the lightweight artwork while the user chooses an agent.
  preload(WALLET_HERO_SRC, { as: "image", fetchPriority: "high" });
  return <NativeOneDashboard capabilityStatusById={capabilityStatusById} displayName={displayName}
    userId={userId} messagesUnreadCount={messagesUnreadCount} identityVerificationStatus={identityVerificationStatus} />;
}
