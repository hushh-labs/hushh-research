import { createElement } from "react";

/** Authored vectors only; the parent owns Vite lifetime and emission. */
export async function loadNativeProfileFormArtwork(profileLoader) {
  const rows = await profileLoader.ssrLoadModule("/components/icons/agents/row-icons.tsx");
  const { PROFILE_ICONS } = await profileLoader.ssrLoadModule("/components/icons/profile-icons.ts");
  const paneIcons = await profileLoader.ssrLoadModule("/components/profile/profile-pane-icons.tsx");
  const accountIcons = await profileLoader.ssrLoadModule("/components/profile/profile-your-account-icons.tsx");
  const payoutInnerIcons = await profileLoader.ssrLoadModule("/components/profile/profile-inner-icons.tsx");
  const payoutSecondaryIcons = await profileLoader.ssrLoadModule("/components/profile/profile-secondary-icons.tsx");
  const { GeminiLogo } = await profileLoader.ssrLoadModule("/components/brand/gemini-logo.tsx");
  const { Brain } = await profileLoader.ssrLoadModule("/components/icons/legacy-ui-icons.tsx");
  const { NATIVE_ACTION_ARTWORK } = await profileLoader.ssrLoadModule("/lib/capacitor/native-action-artwork.ts");
  const { OneRosterAgentIcon } = await profileLoader.ssrLoadModule("/components/icons/agents/one-roster-agent-icon.tsx");
  const { AGENT_ICON_MAP } = await profileLoader.ssrLoadModule("/components/icons/agents/agent-icons.tsx");
  const { ONE_CAPABILITIES } = await profileLoader.ssrLoadModule("/lib/onboarding/one-capabilities.ts");
  const goals = ONE_CAPABILITIES.find(capability => capability.id === "goals");
  if (goals?.icon.kind !== "custom") throw new Error("Goals requires its authored capability glyph");
  return [
    ...[...Object.keys(AGENT_ICON_MAP), "default"].map(agentId => ({ id: `roster-${agentId}`, size: 36,
      icon: props => createElement(OneRosterAgentIcon, { ...props, agentId }) })),
    { id: "roster-goals", size: 36, icon: goals.icon.component },
    ...[...NATIVE_ACTION_ARTWORK].map(([icon, id]) => ({ id, icon })),
    { id: "ai-connection", icon: Brain },
    { id: "style-name", icon: rows.PreferredNameRowIcon },
    { id: "style-tone", icon: rows.ToneRowIcon },
    { id: "style-length", icon: rows.ReplyLengthRowIcon },
    { id: "style-language", icon: rows.LanguageRowIcon },
    { id: "style-punctuation", icon: rows.PunctuationRowIcon },
    { id: "account-name", icon: PROFILE_ICONS.name },
    { id: "account-mail", icon: PROFILE_ICONS.mail },
    { id: "account-phone", icon: PROFILE_ICONS.phone },
    { id: "account-wallet", icon: accountIcons.NativeStaticProfileAccountWalletIcon },
    { id: "account-reset", icon: PROFILE_ICONS.reset },
    { id: "account-delete", icon: PROFILE_ICONS.delete },
    { id: "my-data", icon: PROFILE_ICONS.memory },
    { id: "appearance", icon: paneIcons.NativeStaticProfilePreferenceAppearanceIcon },
    { id: "accent", icon: paneIcons.NativeStaticProfilePreferenceAccentIcon },
    { id: "voice", icon: PROFILE_ICONS.voice },
    { id: "vault-methods", icon: PROFILE_ICONS.vault },
    { id: "vault-password", icon: PROFILE_ICONS.passphrase },
    { id: "payout-receipt", icon: payoutSecondaryIcons.ProfileSecondaryReceiptIcon },
    { id: "payout-warning", icon: payoutInnerIcons.ProfileInnerWarningIcon },
    { id: "payout-progress", icon: payoutInnerIcons.ProfileInnerProgressIcon },
    { id: "payout-review", icon: payoutInnerIcons.ProfileInnerReviewIcon },
    { id: "referral-link", icon: rows.LinkRowIcon },
    { id: "referral-join", icon: rows.JoinRowIcon },
    { id: "referral-agent", icon: rows.UseAgentRowIcon },
    { id: "referral-qualified", icon: rows.QualifiedRowIcon },
    { id: "referral-success", icon: rows.SuccessRowIcon },
    { id: "referral-people", icon: rows.PeopleRowIcon },
    { id: "referral-progress", icon: rows.ProgressRowIcon },
    { id: "referral-review", icon: rows.ReviewRowIcon },
    { id: "referral-warning", icon: rows.WarningRowIcon },
    { id: "gemini", icon: GeminiLogo, original: true, size: 32 },
  ];
}
