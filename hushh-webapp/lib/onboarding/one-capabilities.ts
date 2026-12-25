import { MessageCircle, Target, type LucideIcon } from "@/components/icons";

import {
  FinanceAgentIcon,
  WalletAgentIcon,
  LocationAgentIcon,
  RiaAgentIcon,
  GmailAgentIcon,
  CalendarAgentIcon,
  KycAgentIcon,
  MemoryAgentIcon,
  ConsentAgentIcon,
  MarketplaceAgentIcon,
  CrmAgentIcon,
  FolderRowIcon,
} from "@/components/icons/agents";

import { buildConsentCenterHref } from "@/lib/consent/consent-sheet-route";
import { ROUTES } from "@/lib/navigation/routes";
import { resolveAppEnvironment } from "@/lib/app-env";
import { areGoalsAvailable } from "@/lib/goals/availability";
import { isLocalCrmBuildEnabled } from "@/lib/connected-systems/crm-product-availability";
import {
  ONE_SETUP_CAPABILITY_IDS,
  type OneSetupCapabilityId,
} from "@/lib/onboarding/setup-capability-ids";
import { ONE_CAPABILITY_ICON_CLASS_BY_TONE } from "@/lib/design/agent-theme-registry";

export {
  ONE_SETUP_CAPABILITY_IDS,
  type OneSetupCapabilityId,
} from "@/lib/onboarding/setup-capability-ids";

/**
 * SHARED ONE CAPABILITY CATALOG — single source of truth.
 *
 * These are the capabilities One actually exposes on the `/one` dashboard.
 * Both the dashboard tiles (`components/dashboard/one-dashboard-page.tsx`
 * `buildModes()`) and the pre-auth "what lies ahead" carousel
 * (`components/onboarding/previews/WorkflowsPreviewCompact.tsx`) MUST read
 * from this catalog so a brand-new joiner previews exactly what they'll
 * unlock — no drift between the marketing preview and the real product.
 *
 * Per-tile runtime STATUS (Ready / Setup needed / N pending) is NOT encoded
 * here — that is resolved live by the dashboard from onboarding/consent state.
 * This catalog carries only the stable identity of each capability.
 */

export type OneCapabilityTone =
  | "finance"
  | "ria"
  | "gmail"
  | "calendar"
  | "email"
  | "location"
  | "pkm"
  | "consent"
  | "connected"
  | "messages";

export type OneCapabilityGroup = "workflow" | "memory" | "access";

export type OneCapabilityCustomIconComponent = React.ComponentType<{
  size?: number | string;
  className?: string;
  color?: string;
}>;

export type OneCapabilityIcon =
  | { kind: "lucide"; icon: LucideIcon }
  | { kind: "image"; src: string; alt: string }
  | { kind: "custom"; component: OneCapabilityCustomIconComponent };

export function lucideCapabilityIcon(icon: LucideIcon): OneCapabilityIcon {
  return { kind: "lucide", icon };
}

export function customCapabilityIcon(
  component: OneCapabilityCustomIconComponent,
): OneCapabilityIcon {
  return { kind: "custom", component };
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function imageCapabilityIcon(src: string, alt: string): OneCapabilityIcon {
  return { kind: "image", src, alt };
}

export interface OneCapability {
  id: string;
  /** Stable generated action identity when this capability is in onboarding. */
  setupActionId?: `setup.open_${string}`;
  /** Stable control correlation id when this capability is in onboarding. */
  setupControlId?: `one_setup_tile_${string}`;
  /**
   * Backend agent lane this tile is bound to, or null when the tile is a
   * pure access/preview surface with no agent behind it (consent center or
   * marketplace preview).
   *
   * This is a CONTRACT, not a comment: ids must exist in the backend
   * authored product manifests and are enforced by
   * consent-protocol/scripts/verify_agent_hierarchy_contract.py.
   */
  agentId: string | null;
  title: string;
  /** Plain-language, rookie-safe description of what this capability does. */
  description: string;
  /**
   * Short (≤ ~24 char) label for the cramped onboarding preview rows, where the
   * full `description` would truncate mid-word. Falls back to `description`.
   */
  previewLabel?: string;
  /** Hide this capability from the primary One agent roster while its route remains available. */
  isVisibleOnRoster?: boolean;
  href: string;
  icon: OneCapabilityIcon;
  tone: OneCapabilityTone;
  group: OneCapabilityGroup;
  /** A paused surface remains route-addressable but is omitted from One setup and navigation. */
  availability?: "enabled" | "paused" | "local-only" | "development-only" | "non-production";
  /**
   * True when this capability collects NOTHING from the user — there is no information
   * to enter or connection to authorize, the tab is usable as soon as it opens.
   * Such capabilities are "set up" by taking a one-time look (an Explore tour)
   * rather than by a configuration step. The resolver treats them as
   * `not-started` ("Explore") until the person has explored them once, then
   * `completed` ("Explored"). This keeps the "N of M ready" count honest: an
   * un-explored tab is genuinely "left to set up", never a fabricated "Ready".
   */
  isExploreOnly?: boolean;
  /**
   * True when this capability's real workspace reads or writes vault-backed
   * personal information and therefore needs an UNLOCKED vault to be usable. The setup
   * STEP itself collects nothing and renders pre-vault; this flag only lets the
   * step set honest "you'll set up your vault when it is needed" expectations.
   * The destination owns a contextual vault prerequisite or its own typed
   * continuation; it must not mount token-dependent work before that settles.
   * Consent is
   * the only capability that does not read vault-backed information here.
   */
  requiresVault?: boolean;
}

/**
 * Canonical, ordered list of One's capabilities. Order mirrors the dashboard.
 */
export const ONE_CAPABILITIES: readonly OneCapability[] = [
  {
    id: "goals",
    agentId: null,
    title: "Goals",
    description: "Plan goals and manage tasks and schedules.",
    href: ROUTES.ONE_GOALS,
    icon: customCapabilityIcon(Target),
    tone: "pkm",
    group: "workflow",
    requiresVault: true,
  },
  {
    id: "messages",
    agentId: null,
    title: "Messages",
    description: "Message your connections in one place.",
    href: ROUTES.ONE_MESSAGES,
    icon: lucideCapabilityIcon(MessageCircle),
    tone: "messages",
    group: "workflow",
  },

  {
    id: "finance",
    setupActionId: "setup.open_finance",
    setupControlId: "one_setup_tile_finance",
    agentId: "agent_kai",
    // Public agent name is "Finance" (renamed back from a brief "Investor"
    // pass). Kai remains the internal finance runtime naming: id, routes,
    // contracts, and code identifiers unchanged.
    title: "Finance",
    description: "Market, portfolio, analysis, and Advisor handoff.",
    previewLabel: "Market, portfolio & analysis",
    href: ROUTES.KAI_HOME,
    icon: customCapabilityIcon(FinanceAgentIcon),
    tone: "finance",
    group: "workflow",
    requiresVault: true,
  },
  {
    id: "wallet",
    agentId: "agent_wallet",
    title: "Wallet",
    description: "Every credit and debit card, encrypted in your vault.",
    previewLabel: "Your cards, in your vault",
    href: ROUTES.ONE_WALLET,
    icon: customCapabilityIcon(WalletAgentIcon),
    tone: "pkm",
    group: "workflow",
    requiresVault: true,
  },
  {
    // Second, deliberately. Location was row 6 of 10 and below the fold on a
    // phone; 391 people reached this screen in 30 days and 18 opened Location,
    // while the feature converts at 76% once found. Unlike Finance and Consent
    // it has no inbound entry point -- no push, no toast, no feed row reaches
    // someone who does not already have a share -- so its only discovery path
    // is this list.
    id: "location",
    setupActionId: "setup.open_location",
    setupControlId: "one_setup_tile_location",
    agentId: "agent_location",
    title: "Location",
    description: "Share where you are with people you trust.",
    previewLabel: "Live location & Alerts",
    href: ROUTES.ONE_LOCATION,
    icon: customCapabilityIcon(LocationAgentIcon),
    tone: "location",
    group: "workflow",
    requiresVault: true,
  },
  {
    id: "ria",
    setupActionId: "setup.open_ria",
    setupControlId: "one_setup_tile_ria",
    // RIA setup is an account/persona workflow owned by the existing RIA
    // onboarding route. It is not a separate product-agent delegation lane.
    agentId: null,
    title: "Advisor",
    description: "Advisor verification, profile, clients, and requests.",
    previewLabel: "Advisor profile & verification",
    href: ROUTES.RIA_ONBOARDING,
    icon: customCapabilityIcon(RiaAgentIcon),
    tone: "ria",
    group: "workflow",
    requiresVault: true,
  },
  {
    id: "gmail",
    setupActionId: "setup.open_gmail",
    setupControlId: "one_setup_tile_gmail",
    // Gmail remains a setup/product surface; its conversational reads now
    // belong to the unified Email specialist.
    agentId: "agent_email",
    title: "Mail",
    description: "Receipt sync and purchase-memory review.",
    previewLabel: "Receipt & purchase memory",
    href: ROUTES.GMAIL,
    icon: customCapabilityIcon(GmailAgentIcon),
    tone: "gmail",
    group: "memory",
    requiresVault: true,
  },
  {
    id: "calendar",
    setupActionId: "setup.open_calendar",
    setupControlId: "one_setup_tile_calendar",
    agentId: "agent_calendar",
    title: "Calendar",
    description: "Calendar summaries, availability, and confirmed scheduling.",
    previewLabel: "Availability & scheduling",
    href: ROUTES.CALENDAR,
    icon: customCapabilityIcon(CalendarAgentIcon),
    tone: "calendar",
    group: "workflow",
    requiresVault: true,
  },
  {
    id: "email",
    setupActionId: "setup.open_email",
    setupControlId: "one_setup_tile_email",
    agentId: "agent_kyc",
    title: "KYC",
    description: "Review information requests and approve each response.",
    // Personal Gmail owns the current KYC experience. Keep this legacy
    // compatibility route/runtime available without presenting it as a
    // second standalone agent in One's roster or agent switcher.
    isVisibleOnRoster: false,
    href: ROUTES.ONE_KYC,
    icon: customCapabilityIcon(KycAgentIcon),
    tone: "email",
    group: "workflow",
    requiresVault: true,
  },
  {
    id: "identity-verification",
    agentId: "agent_identity_verification",
    title: "KYC",
    description: "Verify your identity through Stripe.",
    href: ROUTES.ONE_IDENTITY_VERIFICATION,
    icon: customCapabilityIcon(KycAgentIcon),
    tone: "email",
    group: "access",
    availability: "non-production",
  },
  {
    id: "pkm",
    // Memory is a direct private-agent surface, not Marketplace delegation.
    agentId: null,
    title: "Memory",
    description: "Saved knowledge and context you can review.",
    href: ROUTES.PKM,
    icon: customCapabilityIcon(MemoryAgentIcon),
    tone: "pkm",
    group: "memory",
    requiresVault: true,
  },
  {
    id: "consent",
    // Nav owns the consent center: approvals, revocations, and the
    // Connections tab (trusted connections are Nav's domain too).
    agentId: "agent_nav",
    title: "Access",
    description: "Review requests and manage who can see your information.",
    href: buildConsentCenterHref("pending"),
    icon: customCapabilityIcon(ConsentAgentIcon),
    tone: "consent",
    group: "access",
    isExploreOnly: true,
  },
  {
    id: "files",
    agentId: "agent_files",
    title: "Files",
    description: "Store and organize your encrypted files.",
    href: ROUTES.ONE_FILES,
    icon: customCapabilityIcon(FolderRowIcon),
    tone: "pkm",
    group: "memory",
    requiresVault: true,
    // Match the specialist's authored rollout; workspace admission still
    // verifies placement, unlocked ownership, installed capability and analysis consent.
    availability: "non-production",
  },
  {
    id: "marketplace",
    // Preview surface only today; no roster agent behind it.
    agentId: null,
    title: "Information Marketplace",
    description:
      "Preview priced slices of your personal information you could publish.",
    previewLabel: "Priced information slices",
    href: ROUTES.ONE_MARKETPLACE,
    icon: customCapabilityIcon(MarketplaceAgentIcon),
    tone: "pkm",
    group: "access",
    isExploreOnly: true,
    isVisibleOnRoster: false,
  },
  {
    id: "connected-systems",
    setupActionId: "setup.open_connected_systems",
    setupControlId: "one_setup_tile_connected-systems",
    agentId: "agent_connected_systems",
    title: "CRM",
    description: "Approved CRM reads and writes.",
    href: ROUTES.CONNECTED_SYSTEMS,
    icon: customCapabilityIcon(CrmAgentIcon),
    tone: "connected",
    group: "workflow",
    requiresVault: true,
    availability: "local-only",
  },
] as const;

/**
 * The setup journey is intentionally narrower than the full One dashboard.
 * This order is product-authored and must not be re-ranked by status: people
 * should always see the same calm sequence while individual rows update.
 *
 * Memory and Consent remain available in One; they are not account-setup
 * requirements. Information Marketplace remains route-addressable but is not
 * shown in the primary agent roster while the surface is disabled.
 */
export type OneSetupCapability = OneCapability & {
  id: OneSetupCapabilityId;
  setupActionId: `setup.open_${string}`;
  setupControlId: `one_setup_tile_${string}`;
};

function requireOneCapability(id: OneSetupCapabilityId): OneSetupCapability {
  const capability = ONE_CAPABILITIES.find((candidate) => candidate.id === id);
  if (!capability?.setupActionId || !capability.setupControlId) {
    throw new Error(`Missing One setup capability: ${id}`);
  }
  return capability as OneSetupCapability;
}

export const ONE_SETUP_CAPABILITIES: readonly OneSetupCapability[] =
  ONE_SETUP_CAPABILITY_IDS.map(requireOneCapability).filter(
    (capability): capability is OneSetupCapability =>
      isOneCapabilityEnabled(capability),
  );

export function getOneSetupCapability(
  id: string,
): OneSetupCapability | undefined {
  return ONE_SETUP_CAPABILITIES.find((capability) => capability.id === id);
}

/** Lookup a capability by id. */
export function getOneCapability(id: string): OneCapability | undefined {
  return ONE_CAPABILITIES.find((c) => c.id === id);
}

/**
 * Tailwind classes for a capability's icon chip, keyed by tone.
 *
 * Each tone gets its own fixed, mid-lightness brand color — the same hex in
 * both themes, so the tile stays recognizable at a glance regardless of
 * appearance mode. The shared glyph contract is deliberately simple and
 * predictable: ink in light mode and white in dark mode, across the grid,
 * compact list, and top-menu surfaces.
 * Shared so the dashboard tile, the topbar/menu chip, and the onboarding
 * preview render identically.
 */
// Class strings are written out in full (not built from a hex variable) so
// Tailwind's static content scanner can find and generate each utility.
export { ONE_CAPABILITY_ICON_CLASS_BY_TONE };

function isConnectorKillSwitchEnabled(rawValue: string | undefined): boolean {
  const normalized = (rawValue ?? "").trim().toLowerCase();
  if (!normalized) return true;
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on" ||
    normalized === "enabled"
  );
}

export function isOneCapabilityEnabled(
  capability: OneCapability | string | undefined | null,
): boolean {
  const resolved =
    typeof capability === "string" ? getOneCapability(capability) : capability;
  if (
    !resolved ||
    resolved.id === "marketplace" ||
    resolved.availability === "paused"
  ) {
    return false;
  }
  if (resolved.id === "gmail" || resolved.id === "email") {
    return isConnectorKillSwitchEnabled(process.env.NEXT_PUBLIC_ONE_MAIL_ENABLED);
  }
  if (resolved.id === "calendar") {
    return isConnectorKillSwitchEnabled(
      process.env.NEXT_PUBLIC_ONE_CALENDAR_ENABLED,
    );
  }
  if (resolved.id === "location") {
    return isConnectorKillSwitchEnabled(
      process.env.NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED,
    );
  }
  if (resolved.availability === "local-only") return isLocalCrmBuildEnabled();
  if (resolved.id === "goals") return areGoalsAvailable();
  if (resolved.availability === "non-production")
    return resolveAppEnvironment() !== "production";
  if (resolved.availability === "development-only")
    return resolveAppEnvironment() === "development";
  return true;
}
