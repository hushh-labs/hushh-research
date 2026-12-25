import type { ReactNode } from "react";
import type { AgentStructuredExperience } from "@/lib/agent/agui-structured-experiences";

export function ExperienceShell({
  experienceType,
  label,
  title,
  summary,
  icon,
  children,
}: {
  experienceType: AgentStructuredExperience["type"];
  label: string;
  title: string;
  summary: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  const isConsentReview = ["one.information_request_review.v1", "one.document_request_review.v1", "one.drive_share_review.v1", "one.drive_bulk_share_review.v1"].includes(experienceType);
  return (
    <section
      data-experience-type={experienceType}
      data-one-type-scale="16-14-12"
      className={`${isConsentReview ? "consent-presentation-surface " : ""}one-card-swap-enter overflow-hidden rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--card))]`}
    >
      <header className="flex items-start gap-3 px-4 pb-4 pt-4 sm:px-5 sm:pt-5">
        {/* /one iconography: a bare duotone glyph on a transparent well. A
            registry capability glyph keeps its own colour; a utility glyph
            takes the accent. Never a filled tile with a white glyph. */}
        <span data-slot="card-header-icon" className="inline-flex h-10 w-10 shrink-0 items-center justify-center text-accent-strong">
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <p className="ui-text-section-label text-muted-foreground">{label}</p>
          <h3 data-one-type-role="title" className="mt-1 text-one-title font-semibold text-foreground">{title}</h3>
          {summary ? <p data-consent-role="body" className="mt-1 text-one-body text-muted-foreground">{summary}</p> : null}
        </div>
      </header>
      <div className="border-t border-[color:var(--app-card-border-standard)] px-4 py-4 sm:px-5">{children}</div>
    </section>
  );
}
