import Link from "next/link";

import { SettingsRow } from "@/components/app-ui/settings-ui";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import { IdentityVerifiedBadge } from "@/components/profile/identity-verified-badge";
import type { NativeDrawerRow } from "@/lib/capacitor/native-drawers";
import { ROUTES } from "@/lib/navigation/routes";
import { IDENTITY_VERIFICATION_LOADING, identityVerificationDisplay } from "@/lib/profile/identity-verification-display";
import type { IdentityVerificationStatus } from "@/lib/services/identity-verification-service";

export const ACCOUNT_IDENTITY_VERIFICATION_ROW = "account-identity-verification";

export function accountIdentityVerificationRow(status: IdentityVerificationStatus | null, loadFailed: boolean) {
  const display = identityVerificationDisplay(status);
  const detail = loadFailed ? "Verification unavailable · Check status"
    : !status ? IDENTITY_VERIFICATION_LOADING
    : display.verified || display.unavailable ? display.summary
    : `${display.label} · ${display.nextStep}`;
  return { detail, verified: display.verified };
}

export function ProfileIdentityVerificationRow({ detail, verified }: ReturnType<typeof accountIdentityVerificationRow>) {
  if (verified) {
    return (
      <SettingsRow icon={PROFILE_ICONS.security} iconTone="capability" title="Identity verification"
        description={detail} trailing={<IdentityVerifiedBadge />} testId={ACCOUNT_IDENTITY_VERIFICATION_ROW} />
    );
  }
  return (
    <SettingsRow asChild icon={PROFILE_ICONS.security} iconTone="capability" title="Identity verification"
      description={detail} chevron testId={ACCOUNT_IDENTITY_VERIFICATION_ROW}>
      <Link href={ROUTES.ONE_IDENTITY_VERIFICATION} />
    </SettingsRow>
  );
}

export function nativeIdentityVerificationRow(
  { detail, verified }: ReturnType<typeof accountIdentityVerificationRow>,
): NativeDrawerRow {
  return {
    id: ACCOUNT_IDENTITY_VERIFICATION_ROW,
    label: "Identity verification",
    detail,
    enabled: true,
    readOnly: verified,
    chevron: !verified,
    symbol: verified ? "checkmark.seal.fill" : "person.text.rectangle",
  };
}
