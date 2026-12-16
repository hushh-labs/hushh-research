import type { ReactNode, SVGProps } from "react";
import { AccentedKeyIcon } from "@/components/icons/ui/accented-key-icon";
import { AccentedShareNetworkIcon } from "@/components/icons/ui/accented-share-network-icon";
import { PeoplePairIcon, AddPeopleIcon } from "@/components/icons/ui/people-action-icons";

type ProfilePaneIconProps = SVGProps<SVGSVGElement> & {
  size?: number | string;
};

function PaneIcon({
  children,
  size = 24,
  className,
  ...props
}: ProfilePaneIconProps & { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={["profile-pane-icon text-[color:var(--ios-account-label)] [&_.profile-pane-icon-accent]:stroke-[var(--ios-account-accent)] [&_.profile-pane-icon-accent-fill]:fill-[var(--ios-account-accent)]", className].filter(Boolean).join(" ")}
      {...props}
    >
      {children}
    </svg>
  );
}

export function ProfilePaneCopyIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}>
    <path className="profile-pane-icon-accent" d="M9 5V3h12v12h-2" />
    <rect x="3" y="9" width="12" height="12" rx="1.5" />
  </PaneIcon>;
}

export function ProfilePaneShareIcon({ className, ...props }: ProfilePaneIconProps) {
  return <AccentedShareNetworkIcon {...props} className={["profile-pane-icon", className].filter(Boolean).join(" ")} />;
}

export function ProfilePaneBriefcaseIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}>
    <rect x="3" y="7" width="18" height="14" rx="2" />
    <path d="M8 7V3h8v4M3 12a20 20 0 0 0 18 0" />
    <path className="profile-pane-icon-accent" d="M10 13h4v3h-4z" />
  </PaneIcon>;
}

export function ProfilePaneAccountIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="account" {...props}>
      <circle className="profile-pane-icon-accent profile-motion-head" cx="12" cy="7.5" r="3.5" />
      <path className="profile-motion-body" d="M4.8 21c.3-4.7 3-7.1 7.2-7.1s6.9 2.4 7.2 7.1" />
    </PaneIcon>
  );
}

export function ProfilePaneAppearanceIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="sliders-vertical" {...props}>
      <path d="M6 3v18M18 3v18M12 3v18" />
      <circle className="profile-pane-icon-accent-fill profile-motion-knob-1" cx="6" cy="8" r="2.1" stroke="none" />
      <circle className="profile-pane-icon-accent-fill profile-motion-knob-2" cx="12" cy="15" r="2.1" stroke="none" />
      <circle className="profile-pane-icon-accent-fill profile-motion-knob-3" cx="18" cy="10" r="2.1" stroke="none" />
    </PaneIcon>
  );
}

/** Static native template preserved so the iOS asset catalog stays untouched until native regeneration. */
export function NativeStaticProfilePreferenceAppearanceIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}>
    <path d="M4 6h8M16 6h4M4 12h3M11 12h9M4 18h10M18 18h2" />
    <circle cx="14" cy="6" r="2" className="profile-pane-icon-accent-fill" stroke="none" />
    <circle cx="9" cy="12" r="2" />
    <circle cx="16" cy="18" r="2" />
  </PaneIcon>;
}

/** Static native template preserved so the iOS asset catalog stays untouched until native regeneration. */
export function NativeStaticProfilePreferenceAccentIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}>
    <path d="M12 3s6 6.6 6 11a6 6 0 0 1-12 0c0-4.4 6-11 6-11Z" />
    <path d="M9 15.2c.5 1.4 1.5 2.1 3 2.2" className="profile-pane-icon-accent" />
  </PaneIcon>;
}

/** Preferences Appearance artwork with all three slider knobs accented and responsive. */
export function ProfilePreferenceAppearanceIcon(props: ProfilePaneIconProps) {
  return <PaneIcon data-profile-motion="sliders-horizontal" {...props}>
    <path d="M4 6h7.3M16.7 6H20M4 12h2.3M11.7 12H20M4 18h8.8M18.2 18H20" />
    <circle cx="14" cy="6" r="2.25" className="profile-pane-icon-accent-fill profile-motion-hknob-1" stroke="none" />
    <circle cx="9" cy="12" r="2.25" className="profile-pane-icon-accent-fill profile-motion-hknob-2" stroke="none" />
    <circle cx="15.5" cy="18" r="2.25" className="profile-pane-icon-accent-fill profile-motion-hknob-3" stroke="none" />
  </PaneIcon>;
}

export function ProfilePreferenceAccentIcon(props: ProfilePaneIconProps) {
  return <PaneIcon data-profile-motion="droplet" {...props}>
    <path d="M12 3s6 6.6 6 11a6 6 0 0 1-12 0c0-4.4 6-11 6-11Z" />
    <path
      d="M8.2 13.7c1.1.8 2.4.9 3.8.2 1.2-.6 2.4-.5 3.6.3-.3 2.4-2.2 4.1-4.4 4.1-1.6 0-3-.9-3.6-2.4-.2-.7 0-1.5.6-2.2Z"
      className="profile-pane-icon-accent-fill profile-motion-crest"
      stroke="none"
    />
  </PaneIcon>;
}

export function ProfilePreferenceVoiceIcon(props: ProfilePaneIconProps) {
  return <PaneIcon data-profile-motion="voice" {...props}>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M6 11a6 6 0 0 0 12 0M12 17v4M9 21h6" />
    <path d="M5 8.5A8 8 0 0 0 8.2 17" className="profile-pane-icon-accent profile-motion-wave-l" />
    <path d="M19 8.5a8 8 0 0 1-3.2 8.5" className="profile-pane-icon-accent profile-motion-wave-r" />
  </PaneIcon>;
}

export function ProfilePreferenceReasoningIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="reasoning" {...props}>
      <path d="M2.8 12h3.1M18.1 12h3.1" />
      <path className="profile-pane-icon-accent profile-motion-pulse" d="m5.9 12 2.4-5.6 3.5 11.2 2.9-7.8 3.4 2.2" />
      <circle className="profile-pane-icon-accent-fill profile-motion-spark" cx="18.6" cy="6.6" r="1.55" stroke="none" />
    </PaneIcon>
  );
}

export function ProfilePreferenceAiConnectionIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="ai-connection" {...props}>
      <rect x="5" y="5" width="14" height="14" rx="3" />
      <path d="M9 2.5v2.5M15 2.5v2.5M9 19v2.5M15 19v2.5M2.5 9H5M2.5 15H5M19 9h2.5M19 15h2.5" />
      <rect x="9.2" y="9.2" width="5.6" height="5.6" rx="1.4" className="profile-pane-icon-accent-fill profile-motion-core" stroke="none" />
    </PaneIcon>
  );
}

export function ProfilePreferenceBellIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="bell" {...props}>
      <path className="profile-motion-bell-dome" d="M6 9.5a6 6 0 0 1 12 0c0 4.5 1.8 6.2 2.3 7H3.7c.5-.8 2.3-2.5 2.3-7Z" />
      <path className="profile-pane-icon-accent profile-motion-clapper" d="M10 19.3a2.2 2.2 0 0 0 4 0" />
      <path className="profile-pane-icon-accent profile-motion-chime" d="M4.2 5.2A8.8 8.8 0 0 1 7.2 3M19.8 5.2A8.8 8.8 0 0 0 16.8 3" />
    </PaneIcon>
  );
}

export function ProfilePreferenceBellOffIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="bell" {...props}>
      <path className="profile-motion-bell-dome" d="M8.7 4.4A6 6 0 0 1 18 9.5c0 2.5.6 4.1 1.2 5.2M6 9.5c0 4.5-1.8 6.2-2.3 7h12.8" />
      <path className="profile-pane-icon-accent profile-motion-clapper" d="M10 19.3a2.2 2.2 0 0 0 4 0" />
      <path className="profile-pane-icon-accent" d="m3.5 3.5 17 17" />
    </PaneIcon>
  );
}

export function ProfilePreferenceGuideBookIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="terms" {...props}>
      <path d="M12 6.2C10.4 5 8.3 4.5 5.5 4.5A2 2 0 0 0 3.5 6.5v11c0 .8.7 1.5 1.5 1.5 3 0 5.3.6 7 1.8 1.7-1.2 4-1.8 7-1.8.8 0 1.5-.7 1.5-1.5v-11a2 2 0 0 0-2-2c-2.8 0-4.9.5-6.5 1.7Z" />
      <path className="profile-pane-icon-accent profile-motion-lines" d="M12 6.4v14.2M6.5 9.5h2.8M6.5 13h2.8M14.7 9.5h2.8M14.7 13h2.8" />
    </PaneIcon>
  );
}

export function ProfilePreferenceTimerIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="timer" {...props}>
      <circle cx="12" cy="13" r="8" />
      <path d="M9.5 2.8h5" />
      <path className="profile-pane-icon-accent profile-motion-hand" d="M12 9v4l2.8 1.8" />
    </PaneIcon>
  );
}

export function ProfilePaneDeveloperToolsIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="developer" {...props}>
      <path className="profile-motion-bracket-l" d="M8 8 3.8 12 8 16" />
      <path className="profile-motion-bracket-r" d="m16 8 4.2 4-4.2 4" />
      <path className="profile-pane-icon-accent profile-motion-slash" d="m13.8 6.4-3.6 11.2" />
    </PaneIcon>
  );
}

export function ProfilePaneSecurityIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="security" {...props}>
      <path d="M12 2.8 20 6v5.2c0 5-3.3 8.3-8 10-4.7-1.7-8-5-8-10V6z" />
      <path className="profile-pane-icon-accent profile-motion-check" d="m8.4 12 2.3 2.3 4.9-5" />
    </PaneIcon>
  );
}

export function ProfilePaneDevicesIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="devices" {...props}>
      <rect className="profile-motion-lid" x="3" y="5" width="18" height="12" rx="2" />
      <path d="M1.8 20h20.4" />
      <path className="profile-pane-icon-accent profile-motion-cam" d="M9.5 8h5" />
    </PaneIcon>
  );
}

export function ProfilePaneConnectorsIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon {...props}>
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
      <circle className="profile-pane-icon-accent" cx="12" cy="12" r="4" />
    </PaneIcon>
  );
}

/** Cloud hosting artwork matching the iOS `cloud` symbol in the Profile recipe. */
export function ProfilePaneHostingIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="hosting" {...props}>
      <path className="profile-motion-cloud" d="M6.8 18.5h10.7a4.2 4.2 0 0 0 .7-8.35A5.7 5.7 0 0 0 7.2 8.4a4.1 4.1 0 0 0-.4 10.1Z" />
      <path className="profile-pane-icon-accent profile-motion-node" d="M9.5 14.5h5M12 12v5" />
    </PaneIcon>
  );
}

export function ProfilePaneInviteIcon(props: ProfilePaneIconProps) {
  return <PeoplePairIcon {...props} />;
}

export function ProfilePaneAddPeopleIcon(props: ProfilePaneIconProps) {
  return <AddPeopleIcon {...props} />;
}

export function ProfilePaneHelpIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="help" {...props}>
      <circle cx="12" cy="12" r="9" />
      <path className="profile-pane-icon-accent profile-motion-qmark" d="M9.7 9a2.5 2.5 0 1 1 4.1 1.9c-1 .7-1.8 1.2-1.8 2.6" />
      <path className="profile-pane-icon-accent profile-motion-qmark" d="M12 17.3h.01" />
    </PaneIcon>
  );
}

/** Speech bubble in the family's recipe: label-colored outline, accent detail lines. */
export function ProfilePaneMessageIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="message" {...props}>
      <path className="profile-motion-bubble" d="M5 4.5h14a2 2 0 0 1 2 2V15a2 2 0 0 1-2 2h-8.5L6 20.5V17H5a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2Z" />
      <path className="profile-pane-icon-accent profile-motion-lines" d="M7.5 9.2h9M7.5 12.7h5.5" />
    </PaneIcon>
  );
}

/** A neutral task sheet with one accent action, for the To-do empty state. */
export function ProfilePaneTaskAddIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon {...props}>
      <path d="M7 4.5h9l3 3V20H5V6.5a2 2 0 0 1 2-2Z" />
      <path d="M16 4.5V8h3M8.5 11h3.5M8.5 14h3" />
      <path className="profile-pane-icon-accent" d="M15.5 13v5M13 15.5h5" />
    </PaneIcon>
  );
}

/** One voice control shares the Profile line and accent recipe. */
export function ProfilePaneMicrophoneIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon {...props}>
      <rect x="9" y="3" width="6" height="12" rx="3" />
      <path d="M6.5 10.5a5.5 5.5 0 0 0 11 0M12 16v4M9 20h6" />
      <path className="profile-pane-icon-accent" d="M12 5.5v2.5" />
    </PaneIcon>
  );
}

export function ProfilePanePrivacyIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon {...props}>
      <path d="M12 2.8 20 6v5.2c0 5-3.3 8.3-8 10-4.7-1.7-8-5-8-10V6z" />
      <path className="profile-pane-icon-accent" d="M9 11v-1a3 3 0 0 1 6 0v1" />
      <path className="profile-pane-icon-accent" d="M8 11h8v6H8z" />
    </PaneIcon>
  );
}

/** Supplied shield/keyhole artwork, retaining the Profile family's 24px well. */
export function ProfilePrivacyPolicyIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="privacy" strokeWidth="1.75" {...props}>
      <path d="M12 3C9.66 4.35 7.11 5.14 4.5 5.5V11.75C4.5 16.05 7.14 19.39 12 21C16.86 19.39 19.5 16.05 19.5 11.75V5.5C16.89 5.14 14.34 4.35 12 3Z" />
      <path className="profile-pane-icon-accent-fill profile-motion-keyhole" fill="var(--ios-account-accent)" stroke="none" d="M12 8.25A2.15 2.15 0 0 0 10.88 12.24L10.36 15.29A.55.55 0 0 0 10.9 15.93H13.1A.55.55 0 0 0 13.64 15.29L13.12 12.24A2.15 2.15 0 0 0 12 8.25Z" />
    </PaneIcon>
  );
}

export function ProfilePaneTermsIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="terms" {...props}>
      <path d="M7 3h9.5L20 6.5V21H7z" />
      <path className="profile-pane-icon-accent profile-motion-lines" d="M16.5 3v3.5H20M10 11h7M10 15h7M10 19h4" />
      <path d="M4 6h3M4 10h3M4 14h3" />
    </PaneIcon>
  );
}

export function ProfilePaneSignOutIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="sign-out" {...props}>
      <path d="M10 4H4v16h6" />
      <path className="profile-pane-icon-accent profile-motion-exit" d="M13 8l4 4-4 4M8 12h9" />
    </PaneIcon>
  );
}

export function ProfilePaneCardIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon {...props}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path className="profile-pane-icon-accent" d="M3 9h18" />
      <path d="M7 15h3M14 15h3" />
    </PaneIcon>
  );
}

export function ProfilePaneCardNetworkIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon {...props}>
      <path d="m3 8 9-5 9 5H3ZM3 21h18M5 18h14" />
      <path className="profile-pane-icon-accent" d="M6 11v7M12 11v7M18 11v7" />
    </PaneIcon>
  );
}

export function ProfilePaneCalendarIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon {...props}>
      <rect x="4" y="5" width="16" height="16" rx="2" />
      <path d="M4 10h16M8 14h2M14 14h2M8 17h2" />
      <path className="profile-pane-icon-accent" d="M8 3v4M16 3v4" />
    </PaneIcon>
  );
}

export function ProfilePaneKeyIcon(props: ProfilePaneIconProps) {
  return <AccentedKeyIcon size={24} {...props} />;
}

export function ProfilePaneGlobeIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="globe" {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <ellipse className="profile-pane-icon-accent profile-motion-meridian" cx="12" cy="12" rx="4" ry="9" />
    </PaneIcon>
  );
}

export function ProfilePaneWalletIcon(props: ProfilePaneIconProps) {
  return <PaneIcon data-profile-motion="wallet" {...props}><path d="M20 7H5a2 2 0 0 1 0-4h13v4M3 5v14a2 2 0 0 0 2 2h15V7" /><path className="profile-pane-icon-accent profile-motion-clasp" d="M20 11h-5v6h5M17 14h.01" /></PaneIcon>;
}

export function ProfilePanePreviewIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" /><circle className="profile-pane-icon-accent" cx="12" cy="12" r="3" /></PaneIcon>;
}

export function ProfilePanePreviewOffIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon {...props}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle className="profile-pane-icon-accent" cx="12" cy="12" r="3" />
      <path d="m3 3 18 18" />
    </PaneIcon>
  );
}

export function ProfilePaneEditIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}><path d="M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7" /><path className="profile-pane-icon-accent" d="m16 3 5 5-10 10-5 1 1-5L17 4M14 6l5 5" /></PaneIcon>;
}

export function ProfilePanePauseIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}><circle cx="12" cy="12" r="9" /><path className="profile-pane-icon-accent" d="M9 8v8M15 8v8" /></PaneIcon>;
}

export function ProfilePaneResumeIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}><circle cx="12" cy="12" r="9" /><path className="profile-pane-icon-accent" d="m10 8 6 4-6 4Z" /></PaneIcon>;
}

export function ProfilePaneRotateIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}><path d="M4 9a8 8 0 0 1 13-3l3 3M20 15a8 8 0 0 1-13 3l-3-3" /><path className="profile-pane-icon-accent" d="M20 3v6h-6M4 21v-6h6" /></PaneIcon>;
}

export function ProfilePaneDeleteIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props} data-trash-icon="true" style={{ ...props.style, color: "var(--app-destructive)" }}><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15" /><path d="M10 10v7M14 10v7" /></PaneIcon>;
}

export function ProfilePaneScanIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}><path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5" /><path className="profile-pane-icon-accent" d="M7 7h4v4H7zM15 7h2v4h-2M7 15h4v2H7M15 15h2v2h-2" /></PaneIcon>;
}

export function ProfilePaneHistoryIcon(props: ProfilePaneIconProps) {
  return <PaneIcon {...props}><circle cx="12" cy="12" r="9" /><path className="profile-pane-icon-accent" d="M12 6v6l4 2" /></PaneIcon>;
}

export function ProfilePaneSearchIcon(props: ProfilePaneIconProps) {
  return <PaneIcon data-profile-motion="search" {...props}><circle cx="10.5" cy="10.5" r="6.5" /><path className="profile-pane-icon-accent profile-motion-handle" d="m15.5 15.5 5 5" /></PaneIcon>;
}

export function ProfilePaneWorldModelIcon(props: ProfilePaneIconProps) {
  return (
    <PaneIcon data-profile-motion="world-model" {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c4 4.5 4 12.5 0 17-4-4.5-4-12.5 0-17Z" />
      <circle className="profile-pane-icon-accent-fill profile-motion-orbit" cx="17.8" cy="5.8" r="2.3" stroke="none" />
    </PaneIcon>
  );
}
