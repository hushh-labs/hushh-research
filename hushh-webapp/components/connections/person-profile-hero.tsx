import type { ReactNode } from "react";
import { ChevronRight, type FileText } from "@/components/icons";
import { HelperText, IdentityName } from "@/components/app-ui/typography";
import { SectionCard } from "@/lib/morphy-ux/ui/surface-primitives";
import { ConnectionPersonAvatar } from "./connection-person-avatar";
import { ConnectionStatusBadges } from "./connection-status-badges";
import styles from "./person-profile-page.module.css";

import type { PublicAdvisorDetails } from "@/lib/services/person-profile-service";
import {
  buildAdvisorPersonaFitLine,
  formatAdvisorNumericFee,
  formatAdvisorRatingState,
} from "@/lib/advisor-review/persona-ranking";

function isNotCurrentlyRegisteredAdvisor(
  firmName?: string | null,
  regulatorStatus?: string | null,
): boolean {
  const combined = `${firmName || ""} ${regulatorStatus || ""}`.toLowerCase();
  return /\bnot\s+currently\s+registered\b|\bunregistered\b|\binactive\b/.test(combined);
}

/** Presentation only. The profile keeps authority, request lifetimes and actions. */
export function PersonProfileHero({
  profile, status, options, contacts, network, primaryActions, tasks, footer, shareOnly = false,
}: {
  profile: {
    displayName: string;
    photoUrl?: string | null;
    verifiedRole?: string | null;
    advisorDetails?: PublicAdvisorDetails | null;
  };
  shareOnly?: boolean;
  status?: ReactNode;
  options?: ReactNode;
  contacts?: ReactNode;
  network?: ReactNode;
  primaryActions: ReactNode;
  tasks?: ReactNode;
  footer?: ReactNode;
}) {
  const riaVerified = profile.verifiedRole === "Registered investment adviser";
  const adv = riaVerified ? profile.advisorDetails : null;
  const advNotCurrentlyRegistered = Boolean(
    adv && isNotCurrentlyRegisteredAdvisor(adv.firmName, (adv as { regulatorStatus?: string | null }).regulatorStatus),
  );
  const showActiveRiaBadge = riaVerified && !advNotCurrentlyRegistered;
  const advTrustFacts = adv
    ? [
        adv.crd
          ? `CRD ${adv.crd}`
          : advNotCurrentlyRegistered
            ? "IAPD record"
            : `${adv.regulator || "SEC / FINRA"} verified`,
        adv.firmName || null,
        adv.locality || null,
        formatAdvisorNumericFee({ ...adv, name: profile.displayName }),
        formatAdvisorRatingState(adv, advNotCurrentlyRegistered),
      ].filter(Boolean)
    : [];
  const advPersonaFitLine = adv
    ? buildAdvisorPersonaFitLine({ ...adv, name: profile.displayName })
    : null;

  return (
    <SectionCard className={styles.hero}>
      <ProfileCover />
      <div className={styles.heroBody}>
        <div className={styles.identityTop}>
          <ConnectionPersonAvatar
            photoUrl={profile.photoUrl}
            label={profile.displayName}
            verified={Boolean(profile.verifiedRole) && !riaVerified}
            size="profile"
            className={styles.avatar}
            fallbackClassName={styles.avatarFallback}
          />
          <div className={styles.identityStatus}>{status}{options}</div>
        </div>
        <div role="group" aria-label="Relationship actions">
          <div className={styles.nameActions}>
            <div className={styles.identity}>
              <IdentityName className={styles.name} dir="auto">{profile.displayName}</IdentityName>
              {showActiveRiaBadge ? (
                <div className={styles.role}><ConnectionStatusBadges riaVerified /></div>
              ) : advNotCurrentlyRegistered ? (
                <HelperText className={styles.role} data-testid="advisor-not-currently-registered-badge">
                  IAPD record · Not currently registered
                </HelperText>
              ) : profile.verifiedRole ? (
                <HelperText className={styles.role}>{profile.verifiedRole}</HelperText>
              ) : null}
              {adv ? (
                <div className="mt-2 space-y-1.5 text-xs text-muted-foreground" data-testid="advisor-profile-trust-summary">
                  {advTrustFacts.length > 0 ? (
                    <p className="font-medium text-foreground/85">{advTrustFacts.join(" · ")}</p>
                  ) : null}
                  {advPersonaFitLine ? (
                    <p className="font-medium text-primary/90" data-testid="advisor-profile-fit-line">
                      {advPersonaFitLine}
                    </p>
                  ) : null}
                  {adv.servicesOffered && adv.servicesOffered.length > 0 ? (
                    <p>Focus: {adv.servicesOffered.join(", ")}</p>
                  ) : null}
                  {adv.bio ? (
                    <p className="leading-relaxed">{adv.bio}</p>
                  ) : null}
                </div>
              ) : null}
              <div className={styles.contactLines}>{contacts}</div>
              {network}
            </div>
            <div className={styles.primaryActions} data-share-only={shareOnly}>{primaryActions}</div>
          </div>
          <div className={styles.actionCards}>{tasks}</div>
          <div className={styles.heroFooter}>{footer}</div>
        </div>
      </div>
    </SectionCard>
  );
}

export function PersonProfileTaskContent({ label, Icon, tone }: {
  label: string;
  Icon: typeof FileText;
  tone: "blue" | "pink" | "lilac" | "amber";
}) {
  const displayLabel = label === "Request scope" ? "Ask a question"
    : label === "Request cards" ? "Request a card" : label;
  return (
    <span className={styles.actionCardContent} data-tone={tone}>
      <span className={styles.actionIconWell}><Icon className={styles.actionIcon} aria-hidden="true" /></span>
      <span className={styles.actionLabel}>{displayLabel}</span>
      <ChevronRight className={styles.actionArrow} aria-hidden="true" />
    </span>
  );
}

export function PersonProfileEmptyState({ icon, label, description }: {
  icon: ReactNode;
  label: string;
  description?: string;
}) {
  return (
    <SectionCard className={styles.empty}>
      <span className={styles.emptyIcon} aria-hidden="true">{icon}</span>
      <HelperText>{label}</HelperText>
      {description ? <p className="sr-only">{description}</p> : null}
    </SectionCard>
  );
}

/** Original v16 artwork; separate canvases preserve every shape on phone. */
function ProfileCover() {
  return (
    <div className={styles.cover} aria-hidden="true">
      <svg className={styles.coverWide} viewBox="0 0 824 128" preserveAspectRatio="none" focusable="false">
        <rect width="824" height="128" className={styles.coverBase} />
        <rect x="336" y="22" width="224" height="84" rx="42" className={styles.coverPink} />
        <rect x="508" y="22" width="128" height="84" rx="42" className={styles.coverLilac} />
        <circle cx="670" cy="64" r="42" className={styles.coverYellow} />
        <path d="M730 24h28a40 40 0 0 1 0 80h-28Z" className={styles.coverMint} />
      </svg>
      <svg className={styles.coverPhone} viewBox="0 0 358 94" preserveAspectRatio="none" focusable="false">
        <rect width="358" height="94" className={styles.coverBase} />
        <rect x="112" y="18" width="106" height="58" rx="29" className={styles.coverPink} />
        <rect x="187" y="18" width="64" height="58" rx="29" className={styles.coverLilac} />
        <circle cx="271" cy="47" r="29" className={styles.coverYellow} />
        <path d="M313 20h8a27 27 0 0 1 0 54h-8Z" className={styles.coverMint} />
      </svg>
    </div>
  );
}
