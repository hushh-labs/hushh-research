import type { ReactNode } from "react";
import { ChevronRight } from "@/components/icons";
import { RowLabel, RowDescription } from "@/components/app-ui/typography";

type LocationActionGridItem = {
  title: string;
  subtitle?: string;
  ariaLabel: string;
  icon: ReactNode;
  tone: "blue" | "red";
  onClick: () => void;
  controlId: string;
  actionId: string;
  testId?: string;
};

export function LocationActionGrid({ items }: { items: LocationActionGridItem[] }) {
  const regularItems = items.filter((item) => item.tone !== "red");
  const emergencyItem = items.find((item) => item.tone === "red");

  return (
    <section
      aria-label="Actions"
      className="space-y-2.5"
      data-testid="one-location-now-actions"
    >
      <div
        data-one-location-action-grid=""
        className="grid grid-cols-2 gap-2.5"
      >
        {regularItems.map((item) => (
          <button
            key={item.controlId}
            type="button"
            data-testid={item.testId}
            data-one-location-action-cell=""
            data-voice-control-id={item.controlId}
            data-voice-action-id={item.actionId}
            data-voice-label={item.ariaLabel}
            aria-label={item.ariaLabel}
            onClick={item.onClick}
            className="group flex h-[88px] min-h-[88px] min-w-0 flex-col items-center justify-center gap-1.5 rounded-[14px] bg-[color:var(--app-primary-surface)] px-3 py-3 text-center shadow-none ring-1 ring-inset ring-[color:var(--app-separator)] transition-[background-color,transform] [-webkit-tap-highlight-color:transparent] hover:bg-[color:var(--app-secondary-surface)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)]"
          >
            <span
              aria-hidden
              data-one-location-action-icon=""
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center text-[color:var(--app-accent)] [&_svg]:h-[25px] [&_svg]:w-[25px] md:h-9 md:w-9 md:[&_svg]:h-7 md:[&_svg]:w-7"
            >
              {item.icon}
            </span>
            <span className="w-full min-w-0">
              <RowLabel as="span" className="block min-w-0 truncate whitespace-nowrap">
                {item.title}
              </RowLabel>
            </span>
          </button>
        ))}
      </div>
      {emergencyItem ? (
        <button
          key={emergencyItem.controlId}
          type="button"
          data-testid={emergencyItem.testId}
          data-one-location-sms-row=""
          data-one-location-emergency-cell=""
          data-voice-control-id={emergencyItem.controlId}
          data-voice-action-id={emergencyItem.actionId}
          data-voice-label={emergencyItem.ariaLabel}
          aria-label={emergencyItem.ariaLabel}
          onClick={emergencyItem.onClick}
          className="group mt-0 flex min-h-[68px] w-full items-center justify-between gap-3.5 rounded-[14px] bg-[color:var(--app-primary-surface)] px-4 py-2.5 text-left shadow-none ring-1 ring-inset ring-[color:var(--app-separator)] transition-[background-color,transform] [-webkit-tap-highlight-color:transparent] hover:bg-[color:var(--app-destructive-tint)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-destructive-border)]"
        >
          <span className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden
                data-one-location-action-icon=""
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-destructive-tint)] text-[color:var(--app-destructive)] transition-transform"
            >
              {emergencyItem.icon}
            </span>
            <span className="min-w-0">
              <RowLabel
                as="span"
                className="block min-w-0"
              >
                {emergencyItem.title}
              </RowLabel>
              <RowDescription data-location-type-role="row-description"
                as="span"
                className="mt-0.5 block min-w-0 !text-[13px] !font-medium !leading-[18px] !text-[color:var(--app-destructive)]"
              >
                {emergencyItem.subtitle}
              </RowDescription>
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className="h-5 w-5 shrink-0 text-[color:var(--app-tertiary-label)]"
          />
        </button>
      ) : null}
    </section>
  );
}
