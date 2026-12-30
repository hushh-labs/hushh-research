import { advisorReviewReference } from "@/lib/advisor-review/contract";
import { peopleSharePreview } from "@/lib/direct-messages/shared-content-contract";
import { financeReference } from "./contract";
import { walletMessagePreview } from "@/lib/wallet/wallet-card-share";
import { loginSharePreview } from "@/lib/secrets/login-share";

export function connectionMessagePreview(content: string): string {
  const nativeShare = peopleSharePreview(content);
  if (nativeShare) return nativeShare;
  const loginShare = loginSharePreview(content);
  if (loginShare) return loginShare;
  return advisorReviewReference(content)
    ? "Advisor introduction"
    : financeReference(content)
      ? "Shared Finance"
      : walletMessagePreview(content);
}
