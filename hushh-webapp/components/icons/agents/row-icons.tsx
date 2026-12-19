"use client";

import {
  AddressBook,
  ArrowCounterClockwise,
  ArrowsClockwise,
  ArrowsCounterClockwise,
  Broadcast,
  Buildings,
  ChatCircle,
  CheckCircle,
  CircleHalf,
  ClipboardText,
  Cloud,
  Devices,
  Ear,
  Eye,
  FolderSimple,
  Globe,
  HourglassMedium,
  House,
  LinkBreak,
  LinkSimple,
  LockKey,
  Microphone,
  Palette,
  Pause,
  PencilSimple,
  Phone,
  Play,
  SealCheck,
  Siren,
  Tray,
  UserPlus,
  UsersThree,
  Vault,
  Warning,
  type Icon,
} from "@phosphor-icons/react";

import { AndroidIcon, AppleIcon } from "@/lib/morphy-ux/social-icons";
import { AccentedKeyIcon } from "../ui/accented-key-icon";
import { AccentedShareNetworkIcon } from "../ui/accented-share-network-icon";

import type { AgentIconProps } from "./agent-icons";

/**
 * Semantic row glyphs for `SettingsRow iconTone="capability"`.
 *
 * The Profile menu draws each row as an authored Phosphor outline glyph in its
 * own signature colour on a transparent well, the way /one draws its launcher
 * (founder direction, 2026-09-27). Nested screens used to fall back to legacy
 * utility names on coloured or gray tiles, so the same idea looked different
 * one tap deeper. These exports give every recurring row concept one glyph
 * and one colour, so a concept reads the same wherever it appears.
 *
 * Colours come from the hushh-icon-theme palette. Native 256 viewBox, no
 * backplate: the row's capability tone owns sizing, never the glyph.
 */
const ROW_TONE = {
  emerald: "#10B981",
  amber: "#F59E0B",
  purple: "#8B5CF6",
  rose: "#E11D48",
  sky: "#0284C7",
  cobalt: "#2563EB",
  indigo: "#6366F1",
  red: "#EF4444",
  accent: "var(--app-accent)",
} as const;

function createRowIcon(glyph: Icon, defaultColor: string, name: string) {
  const Glyph = glyph;
  function RowIcon({
    size = "1em",
    weight = "regular",
    color = defaultColor,
    ...props
  }: AgentIconProps) {
    return <Glyph size={size} weight={weight} color={color} {...props} />;
  }
  RowIcon.displayName = name;
  return RowIcon;
}

// Identity and account
export const PhoneRowIcon = createRowIcon(Phone, ROW_TONE.emerald, "PhoneRowIcon");
export const DiscoverableRowIcon = createRowIcon(AddressBook, ROW_TONE.sky, "DiscoverableRowIcon");
export const ResetRowIcon = createRowIcon(ArrowCounterClockwise, ROW_TONE.amber, "ResetRowIcon");
export { AppleTrashIcon as DeleteRowIcon } from "../ui/trash-icon";

// Preferences
export const AppearanceRowIcon = createRowIcon(CircleHalf, ROW_TONE.indigo, "AppearanceRowIcon");
export const AccentRowIcon = createRowIcon(Palette, ROW_TONE.accent, "AccentRowIcon");
export const VoiceRowIcon = createRowIcon(Microphone, ROW_TONE.purple, "VoiceRowIcon");
export const LiveVoiceRowIcon = createRowIcon(Broadcast, ROW_TONE.emerald, "LiveVoiceRowIcon");
export const SpeakerSafeRowIcon = createRowIcon(Ear, ROW_TONE.amber, "SpeakerSafeRowIcon");

// Vault and access
export const VaultRowIcon = createRowIcon(Vault, ROW_TONE.cobalt, "VaultRowIcon");
export const PassphraseRowIcon = AccentedKeyIcon;
export const KeyRowIcon = AccentedKeyIcon;
export const LockedRowIcon = createRowIcon(LockKey, ROW_TONE.indigo, "LockedRowIcon");
export const BrowserPasskeyRowIcon = createRowIcon(Globe, ROW_TONE.sky, "BrowserPasskeyRowIcon");
export const OtherDevicesRowIcon = createRowIcon(Devices, ROW_TONE.indigo, "OtherDevicesRowIcon");

export function AppleVaultRowIcon({
  size = "1em",
  className,
  style,
}: AgentIconProps) {
  const numericSize = typeof size === "number" ? size : 18;
  return (
    <AppleIcon
      size={numericSize}
      className={className ? `text-foreground ${className}` : "text-foreground"}
      {...(style ? { style } : {})}
    />
  );
}
AppleVaultRowIcon.displayName = "AppleVaultRowIcon";

export function AndroidVaultRowIcon({
  size = "1em",
  className,
  color = "#3DDC84",
}: AgentIconProps) {
  const numericSize = typeof size === "number" ? size : 18;
  return <AndroidIcon size={numericSize} color={color} className={className} />;
}
AndroidVaultRowIcon.displayName = "AndroidVaultRowIcon";

export function FaceIdRowIcon({
  size = "1em",
  color = ROW_TONE.cobalt,
  className,
  ...props
}: AgentIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
      {...props}
    >
      <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M4 16v2a2 2 0 0 0 2 2h2M16 20h2a2 2 0 0 0 2-2v-2" />
      <path d="M9 10v1M15 10v1M12 10v3h-1M9.5 15.5a3.5 3.5 0 0 0 5 0" />
    </svg>
  );
}
FaceIdRowIcon.displayName = "FaceIdRowIcon";

// Sync, status and lifecycle
export const SyncRowIcon = createRowIcon(ArrowsClockwise, ROW_TONE.sky, "SyncRowIcon");
export const RotateRowIcon = createRowIcon(ArrowsCounterClockwise, ROW_TONE.purple, "RotateRowIcon");
export const WarningRowIcon = createRowIcon(Warning, ROW_TONE.amber, "WarningRowIcon");
export const ProgressRowIcon = createRowIcon(HourglassMedium, ROW_TONE.amber, "ProgressRowIcon");
export const ReviewRowIcon = createRowIcon(ClipboardText, ROW_TONE.sky, "ReviewRowIcon");
export const QualifiedRowIcon = createRowIcon(SealCheck, ROW_TONE.emerald, "QualifiedRowIcon");
export const SuccessRowIcon = createRowIcon(CheckCircle, ROW_TONE.emerald, "SuccessRowIcon");
export const PauseRowIcon = createRowIcon(Pause, ROW_TONE.amber, "PauseRowIcon");
export const ResumeRowIcon = createRowIcon(Play, ROW_TONE.emerald, "ResumeRowIcon");

// Mail and connections
export const InboxRowIcon = createRowIcon(Tray, ROW_TONE.rose, "InboxRowIcon");
export const DisconnectRowIcon = createRowIcon(LinkBreak, ROW_TONE.red, "DisconnectRowIcon");

// Sharing, people and invitations
export const LinkRowIcon = createRowIcon(LinkSimple, ROW_TONE.cobalt, "LinkRowIcon");
export const ShareRowIcon = AccentedShareNetworkIcon;
export const JoinRowIcon = createRowIcon(UserPlus, ROW_TONE.purple, "JoinRowIcon");
export const PeopleRowIcon = createRowIcon(UsersThree, ROW_TONE.indigo, "PeopleRowIcon");
/** An SOS alert from someone who listed you as an emergency contact. */
export const EmergencyRowIcon = createRowIcon(Siren, ROW_TONE.red, "EmergencyRowIcon");
export const InviteCodeRowIcon = AccentedKeyIcon;
/** Talking to an agent: the same chat glyph as the one control that opens One. */
export const UseAgentRowIcon = createRowIcon(ChatCircle, ROW_TONE.indigo, "UseAgentRowIcon");

// Information and editing
export const FolderRowIcon = createRowIcon(FolderSimple, ROW_TONE.indigo, "FolderRowIcon");
export const PreviewRowIcon = createRowIcon(Eye, ROW_TONE.sky, "PreviewRowIcon");
export const EditRowIcon = createRowIcon(PencilSimple, ROW_TONE.cobalt, "EditRowIcon");

// Where the agent lives: one building shared with others, the person's own
// cloud, or a home of its own that Hussh runs.
export const SharedHostingRowIcon = createRowIcon(Buildings, ROW_TONE.indigo, "SharedHostingRowIcon");
export const OwnCloudRowIcon = createRowIcon(Cloud, ROW_TONE.sky, "OwnCloudRowIcon");
export const DedicatedHostingRowIcon = createRowIcon(House, ROW_TONE.emerald, "DedicatedHostingRowIcon");
// How One writes to the owner (Preferences)
export { PreferredNameRowIcon, ToneRowIcon, ReplyLengthRowIcon, LanguageRowIcon, PunctuationRowIcon } from "../ui/profile-writing-icons";
