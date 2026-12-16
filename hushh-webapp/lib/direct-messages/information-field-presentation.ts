import type { RequestablePersonScope } from "@/lib/services/person-profile-service";

// Only translate exact machine-generated labels. Owner-authored names remain
// untouched, and the opaque scope reference is never changed.
const FIELD_LABELS: Readonly<Record<string, string>> = {
  "source statement period start": "Statement start date",
  "source statement period end": "Statement end date",
  "source account type": "Account type",
  "holdings unrealized gain loss pct": "Holding: unrealized gain or loss (%)",
  "holdings estimated annual income": "Holding: estimated annual income",
  "saved places locations items address details house or flat": "Saved place: house or flat",
  "saved places locations items address details postal code": "Saved place: postal code",
};

const DOMAIN_LABELS: Readonly<Record<string, string>> = {
  financial: "Financial information",
  location: "Places and location",
  health: "Health",
  professional: "Work",
  personal: "Personal information",
};

function normalizedLabel(value: string): string {
  return value.trim().toLowerCase().replace(/[_\s]+/g, " ");
}

export function messageInformationField(scope: RequestablePersonScope): RequestablePersonScope {
  const label = scope.label?.trim();
  return { ...scope, label: label ? FIELD_LABELS[normalizedLabel(label)] ?? label : "Selected information" };
}

export function messageInformationGroup(scope: RequestablePersonScope): string {
  const domain = scope.domain?.trim().toLowerCase();
  return domain ? DOMAIN_LABELS[domain] ?? "Other information" : "Other information";
}
