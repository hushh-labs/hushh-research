import type { User } from "firebase/auth";
import { AccountIdentityService } from "@/lib/services/account-identity-service";
import { ApiError, apiErrorCode } from "@/lib/services/api-client";

/**
 * Settle a provider conflict with the server. Returns only when the number now
 * belongs to this account; a live holder keeps the original conflict.
 */
export async function claimReleasedPhone(user: User, token: string, phone: string, conflict: unknown): Promise<void> {
  try {
    const identity = await AccountIdentityService.claimCurrentUserPhone(user, token);
    if (AccountIdentityService.hasVerifiedPhone(identity) && identity?.phone_number === phone) return;
  } catch (error) {
    const detail = error instanceof ApiError ? (error.payload as { detail?: { session_released?: unknown } } | null)?.detail : null;
    // The leftover phone-only sign-in is gone, so a new code links normally.
    if (apiErrorCode(error) === "PHONE_VERIFICATION_CHANGED" && detail?.session_released === true) {
      throw new ApiError("This number is free now. Request a new code to finish.", 409, { code: "PHONE_SESSION_RELEASED" });
    }
  }
  throw conflict;
}
