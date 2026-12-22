"use client";

import type { ReactNode } from "react";
import { ConnectorVectorGlyph } from "@/components/agent/connector-brand-mark";
import { GeminiLogo } from "@/components/brand/gemini-logo";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import {
  ProfilePaneAccountIcon,
  ProfilePaneAppearanceIcon,
  ProfilePaneDevicesIcon,
  ProfilePaneGlobeIcon,
  ProfilePaneHelpIcon,
  ProfilePaneHostingIcon,
  ProfilePaneInviteIcon,
  ProfilePaneKeyIcon,
  ProfilePaneMicrophoneIcon,
  ProfilePanePrivacyIcon,
  ProfilePaneSecurityIcon,
  ProfilePaneShareIcon,
  ProfilePaneTermsIcon,
  ProfilePaneWalletIcon,
  ProfilePrivacyPolicyIcon,
} from "@/components/profile/profile-pane-icons";
import type { ProfilePaneLocation } from "@/lib/navigation/profile-pane";

const KNOWN_CONNECTOR_BRANDS = new Set([
  "gmail",
  "calendar",
  "drive",
  "contacts",
  "plaid",
  "stripe",
  "attio",
  "github",
  "notion",
  "slack",
  "linear",
  "instagram",
  "linkedin",
]);

/**
 * Resolves the parent list icon for any pushed Profile panel or detail screen
 * (Origin-to-Detail Icon Continuity). Never falls back to generic sparkle glyphs.
 */
export function resolveProfilePaneHeaderIcon(
  location: ProfilePaneLocation,
): ReactNode | null {
  const detail = location.detail?.trim().toLowerCase() ?? null;
  const ConnectorsIcon = PROFILE_ICONS.connectors;
  const PhoneIcon = PROFILE_ICONS.phone;
  const RefreshIcon = PROFILE_ICONS.refresh;
  const PayoutsIcon = PROFILE_ICONS.payouts;
  const PricingIcon = PROFILE_ICONS.pricing;
  const MailIcon = PROFILE_ICONS.mail;
  if (detail) {
    const connectorId = detail.startsWith("connector:")
      ? detail.slice("connector:".length)
      : detail;
    if (KNOWN_CONNECTOR_BRANDS.has(connectorId)) {
      return (
        <span
          aria-hidden="true"
          data-profile-header-icon={`connector:${connectorId}`}
          className="inline-flex size-6 shrink-0 items-center justify-center"
        >
          <ConnectorVectorGlyph id={connectorId} variant="profile" className="!size-5" />
        </span>
      );
    }
    if (detail === "gemini") {
      return (
        <span aria-hidden="true" data-profile-header-icon="gemini" className="inline-flex size-6 shrink-0 items-center justify-center">
          <GeminiLogo tone="brand" decorative className="size-5" />
        </span>
      );
    }
    if (detail === "voice") {
      return <ProfilePaneMicrophoneIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "phone") {
      return <PhoneIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "hosting-details") {
      return <ProfilePaneHostingIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "update-details") {
      return <RefreshIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "sharing") {
      return <ProfilePaneShareIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "kai-preferences") {
      return <ProfilePaneWalletIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "vault") {
      return <ProfilePaneKeyIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "session") {
      return <ProfilePaneSecurityIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "trusted-devices") {
      return <ProfilePaneDevicesIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "gmail-connection" || detail === "gmail-actions") {
      return (
        <span aria-hidden="true" data-profile-header-icon="connector:gmail" className="inline-flex size-6 shrink-0 items-center justify-center">
          <ConnectorVectorGlyph id="gmail" variant="profile" className="!size-5" />
        </span>
      );
    }
    if (detail === "terms") {
      return <ProfilePaneTermsIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (detail === "privacy") {
      return <ProfilePrivacyPolicyIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
    if (location.panel === "connectors") {
      return <ConnectorsIcon width={20} height={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    }
  }

  switch (location.panel) {
    case "connectors":
    case "connected-systems":
      return <ConnectorsIcon width={20} height={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "account":
      return <ProfilePaneAccountIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "hosting":
      return <ProfilePaneHostingIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "software-updates":
      return <RefreshIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "preferences":
      return <ProfilePaneAppearanceIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "security":
      return <ProfilePaneSecurityIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "referrals":
      return <ProfilePaneInviteIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "legal":
      return <ProfilePanePrivacyIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "support":
      return <ProfilePaneHelpIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "payouts":
      return <PayoutsIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "request-pricing":
      return <PricingIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "net-worth-score":
      return <ProfilePaneWalletIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "my-data":
      return <ProfilePaneWalletIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "world-model":
      return <ProfilePaneGlobeIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    case "gmail":
      return <MailIcon size={20} className="shrink-0 text-foreground/85" aria-hidden="true" />;
    default:
      return null;
  }
}
