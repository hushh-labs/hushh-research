import { createRoot } from "react-dom/client";
import { SettingsGroup, SettingsRow } from "../../components/app-ui/settings-ui";
import { PROFILE_ICONS } from "../../components/icons/profile-icons";
import { ProfileDisclosureGroup, ProfileInlineDisclosure } from "../../components/profile/profile-disclosure-group";
import TrustedDevicesPage from "../../components/profile/trusted-devices-page";
import type { TrustedDevicesModel } from "../../components/profile/use-trusted-devices-model";

const model = {
  devices: [
    {
      device_id: "mac-active",
      device_name: "Kushal's MacBook Pro",
      platform: "macos",
      status: "active",
      created_at: 1_700_000_000_000,
      last_used_at: 1_700_000_100_000,
    },
    {
      device_id: "mac-revoked-1",
      device_name: "Old MacBook Air",
      platform: "macos",
      status: "revoked",
      created_at: 1_600_000_000_000,
      last_used_at: 1_650_000_000_000,
    },
    {
      device_id: "web-current",
      device_name: "Chrome on macOS",
      platform: "web",
      status: "active",
      created_at: 1_700_000_000_000,
      last_used_at: 1_700_000_200_000,
    },
    {
      device_id: "web-2",
      device_name: "Safari on macOS",
      platform: "web",
      status: "active",
      created_at: 1_700_000_000_000,
      last_used_at: 1_700_000_150_000,
    },
    {
      device_id: "web-3",
      device_name: "Firefox on Linux",
      platform: "web",
      status: "active",
      created_at: 1_700_000_000_000,
      last_used_at: 1_700_000_050_000,
    },
    {
      device_id: "web-4",
      device_name: "Edge on Windows",
      platform: "web",
      status: "active",
      created_at: 1_700_000_000_000,
      last_used_at: 1_700_000_010_000,
    },
  ],
  busy: false,
  loading: false,
  refreshing: false,
  error: null,
  uncertain: false,
  currentBrowserDeviceId: "web-current",
  pruningWeb: false,
  pruneNotice: null,
  pruneWebConfirmOpen: false,
  confirmation: null,
  verificationUnfinished: false,
  cancellableVerification: false,
  puppyAccess: {},
  puppyReady: false,
  changingPuppy: null,
  puppyNotice: null,
  pendingPuppyWithdrawal: [],
  pendingPodRevocations: [],
  proof: { view: null },
  choose: () => {},
  cancel: () => {},
  confirm: () => {},
  refresh: async () => {},
  openPruneWebConfirm: () => {},
  closePruneWebConfirm: () => {},
  confirmPruneWeb: async () => {},
  showPuppyAccess: () => false,
  changePuppyAccess: async () => {},
  testPuppyRelay: async () => {},
} as unknown as TrustedDevicesModel;

function Fixture() {
  return (
    <main className="app-page-shell mx-auto w-full max-w-xl space-y-5 p-4">
      <SettingsGroup title="Your settings" separatorInset rowSizing="uniform">
        <SettingsRow icon={PROFILE_ICONS.account} iconTone="capability" title="Your account" chevron />
        <SettingsRow icon={PROFILE_ICONS.connectors} iconTone="capability" title="Connectors" chevron />
        <SettingsRow icon={PROFILE_ICONS.preferences} iconTone="capability" title="Preferences" chevron />
        <SettingsRow icon={PROFILE_ICONS.security} iconTone="capability" title="Security & privacy" chevron />
        <ProfileInlineDisclosure
          icon={PROFILE_ICONS.preferences}
          title="More settings (6)"
          description="Payouts, referrals, updates, and help"
          testId="profile-more-settings-toggle"
        >
          <SettingsRow icon={PROFILE_ICONS.payouts} iconTone="capability" title="Payouts" chevron />
          <SettingsRow icon={PROFILE_ICONS.invite} iconTone="capability" title="Invite friends" chevron />
          <SettingsRow icon={PROFILE_ICONS.support} iconTone="capability" title="Help & feedback" chevron />
        </ProfileInlineDisclosure>
      </SettingsGroup>

      <ProfileDisclosureGroup
        icon={PROFILE_ICONS.reset}
        tone="destructive"
        title="Reset & delete account"
        description="Clear saved details or permanently delete your account."
        testId="account-danger-zone-toggle"
      >
        <SettingsRow icon={PROFILE_ICONS.reset} iconTone="capability" tone="destructive" title="Reset account" chevron />
        <SettingsRow icon={PROFILE_ICONS.delete} iconTone="capability" tone="destructive" title="Delete account" chevron />
      </ProfileDisclosureGroup>

      <TrustedDevicesPage panePresentation model={model} renderConfirmation={false} showPuppySetup={false} />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
