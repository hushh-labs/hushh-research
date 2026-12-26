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
      className={`${isConsentReview ? "consent-presentation-surface " : ""}one-card-swap-enter max-w-[32rem] overflow-hidden rounded-[6px_18px_18px_18px] bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--app-section-label:var(--muted-foreground)] [--app-secondary-label:var(--muted-foreground)]`}
    >
      <header className="flex items-start gap-3 px-4 pb-3 pt-3.5">
        {/* /one iconography: a bare duotone glyph on a transparent well. A
            registry capability glyph keeps its own colour; a utility glyph
            takes the accent. Never a filled tile with a white glyph. */}
        <span data-slot="card-header-icon" className="inline-flex h-9 w-9 shrink-0 items-center justify-center text-accent-strong">
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <p className="ui-text-section-label text-muted-foreground">{label}</p>
          <h3 data-one-type-role="title" className="mt-0.5 text-one-title font-semibold text-foreground">{title}</h3>
          {summary ? <p data-consent-role="body" className="mt-0.5 text-one-caption text-muted-foreground">{summary}</p> : null}
        </div>
      </header>
      <div className="border-t border-foreground/[0.08] px-4 py-3">{children}</div>
    </section>
  );
}
