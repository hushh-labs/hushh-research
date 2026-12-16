import { ConnectorsShortcutIcon } from "./ui/weave-connector-icon";
import {
  ProfilePaneAccountIcon, ProfilePaneAppearanceIcon, ProfilePaneSecurityIcon,
  ProfilePaneDevicesIcon, ProfilePaneHostingIcon, ProfilePaneInviteIcon,
  ProfilePaneHelpIcon, ProfilePrivacyPolicyIcon, ProfilePaneTermsIcon,
  ProfilePaneSignOutIcon, ProfilePaneWalletIcon, ProfilePaneWorldModelIcon,
  ProfilePaneDeveloperToolsIcon, ProfilePaneMessageIcon, ProfilePaneGlobeIcon,
  ProfilePreferenceAppearanceIcon, ProfilePreferenceAccentIcon, ProfilePreferenceVoiceIcon,
  ProfilePreferenceReasoningIcon, ProfilePreferenceAiConnectionIcon,
  ProfilePreferenceBellIcon, ProfilePreferenceBellOffIcon,
  ProfilePreferenceGuideBookIcon, ProfilePreferenceTimerIcon,
} from "../profile/profile-pane-icons";
import {
  ProfileAccountNameIcon, ProfileAccountMailIcon, ProfileAccountPhoneIcon,
  ProfileAccountProviderIcon, ProfileAccountWalletIcon, ProfileAccountResetIcon,
  ProfileAccountDeleteIcon, ProfileAccountBankIcon, ProfileAccountPriceIcon,
} from "../profile/profile-your-account-icons";
import {
  ProfileSecondaryFingerprintIcon, ProfileSecondaryPassphraseIcon,
  ProfileSecondaryRefreshIcon, ProfileSecondaryInboxIcon,
  ProfileSecondaryLocationIcon, ProfileSecondaryVisibilityIcon,
} from "../profile/profile-secondary-icons";
import {
  ProfileInnerPeopleIcon, ProfileInnerReviewIcon, ProfileInnerLinkIcon,
  ProfileInnerJoinIcon, ProfileInnerAgentIcon, ProfileInnerQualifiedIcon,
  ProfileInnerSuccessIcon, ProfileInnerProgressIcon, ProfileInnerWarningIcon,
} from "../profile/profile-inner-icons";

/** Approved Profile artwork, shared by React rows and generated native templates.
 * Keep the original geometry; capability/launcher palettes are independent. */
export const PROFILE_ICONS = {
  account: ProfilePaneAccountIcon, preferences: ProfilePaneAppearanceIcon,
  security: ProfilePaneSecurityIcon, devices: ProfilePaneDevicesIcon,
  connectors: ConnectorsShortcutIcon, hosting: ProfilePaneHostingIcon, invite: ProfilePaneInviteIcon,
  support: ProfilePaneHelpIcon, privacy: ProfilePrivacyPolicyIcon,
  terms: ProfilePaneTermsIcon, signOut: ProfilePaneSignOutIcon,
  memory: ProfilePaneWalletIcon, worldModel: ProfilePaneWorldModelIcon,
  payouts: ProfileAccountBankIcon, pricing: ProfileAccountPriceIcon,
  developerTools: ProfilePaneDeveloperToolsIcon, name: ProfileAccountNameIcon, mail: ProfileAccountMailIcon,
  phone: ProfileAccountPhoneIcon, provider: ProfileAccountProviderIcon,
  wallet: ProfileAccountWalletIcon, reset: ProfileAccountResetIcon,
  delete: ProfileAccountDeleteIcon, vault: ProfileSecondaryFingerprintIcon,
  passphrase: ProfileSecondaryPassphraseIcon, refresh: ProfileSecondaryRefreshIcon,
  inbox: ProfileSecondaryInboxIcon, location: ProfileSecondaryLocationIcon,
  visibility: ProfileSecondaryVisibilityIcon, people: ProfileInnerPeopleIcon,
  review: ProfileInnerReviewIcon,
  appearance: ProfilePreferenceAppearanceIcon, accent: ProfilePreferenceAccentIcon,
  voice: ProfilePreferenceVoiceIcon,
  reasoning: ProfilePreferenceReasoningIcon,
  aiConnection: ProfilePreferenceAiConnectionIcon,
  bell: ProfilePreferenceBellIcon,
  bellOff: ProfilePreferenceBellOffIcon,
  guide: ProfilePreferenceGuideBookIcon,
  timer: ProfilePreferenceTimerIcon,
  message: ProfilePaneMessageIcon,
  globe: ProfilePaneGlobeIcon,
  referralLink: ProfileInnerLinkIcon, referralJoin: ProfileInnerJoinIcon,
  referralAgent: ProfileInnerAgentIcon, referralQualified: ProfileInnerQualifiedIcon,
  referralSuccess: ProfileInnerSuccessIcon, referralProgress: ProfileInnerProgressIcon,
  referralWarning: ProfileInnerWarningIcon,
} as const;
