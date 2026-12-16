import type { IdentityVerificationStatus } from "@/lib/services/identity-verification-service";

export const IDENTITY_VERIFICATION_LOADING = "Loading identity verification…";
export const IDENTITY_VERIFICATION_UNAVAILABLE = "Identity verification is unavailable right now.";
export const VERIFIED_IDENTITY_COPY = "Verified · Good to go";

const statuses = {
  notStarted: { label: "Not started", nextStep: "Start your identity verification." },
  inProgress: { label: "In progress", nextStep: "Check for an update from Stripe." },
  resume: { label: "In progress", nextStep: "Finish your verification on Stripe." },
  actionNeeded: { label: "Action needed", nextStep: "Review the failed check and retry on Stripe." },
  verified: { label: "Verified", nextStep: "Good to go" },
  couldNotVerify: { label: "Could not verify", nextStep: "Open verification for your next step." },
} as const;

const dateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  year: "numeric",
  month: "short",
  day: "numeric",
});

const compactDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "numeric",
  day: "numeric",
});

export function identityVerificationDisplay(status: IdentityVerificationStatus | null) {
  const unavailable = status?.errorCode === "endpoint_unavailable";
  const verified = !unavailable && status?.status === "verified";
  const retry = !unavailable && (status?.status === "canceled" ||
    (status?.status === "requires_input" && Boolean(status.errorCode)));
  const display = unavailable
    ? status.unavailableAfterAttempt ? statuses.couldNotVerify : statuses.notStarted
    : verified ? statuses.verified
    : status?.status === "canceled" ? statuses.couldNotVerify
    : retry ? statuses.actionNeeded
    : status?.status === "processing" ? statuses.inProgress
    : status?.status === "requires_input" ? statuses.resume
    : statuses.notStarted;
  const timestamp = verified && status.verifiedAt ? Date.parse(status.verifiedAt) : NaN;
  const date = Number.isFinite(timestamp) ? dateFormatter.format(timestamp) : null;
  const compactDate = date ? compactDateFormatter.format(timestamp) : null;
  const summary = verified ? [VERIFIED_IDENTITY_COPY, date].filter(Boolean).join(" · ")
    : unavailable ? `${display.label} · Unavailable` : display.label;
  return {
    label: display.label,
    nextStep: unavailable ? "Check status or get help in chat." : display.nextStep,
    summary,
    date,
    compactDate,
    verified,
    unavailable,
    retry,
  };
}

const failedChecks = {
  document_expired: ["U.S. photo ID", "Use a current, unexpired U.S. ID."],
  document_type_not_supported: ["U.S. photo ID", "Use a U.S. driver’s license, state ID, or passport."],
  document_country_not_supported: ["U.S. photo ID", "Use a photo ID issued in the United States."],
  document_unverified_other: ["U.S. photo ID", "Take a clear photo showing all corners of your ID."],
  selfie_document_missing_photo: ["Selfie", "Use a U.S. ID with a visible portrait."],
  selfie_face_mismatch: ["Selfie", "Take a new selfie with your full face visible."],
  selfie_manipulated: ["Selfie", "Take a live selfie without filters."],
  selfie_unverified_other: ["Selfie", "Take a new selfie in even lighting."],
  id_number_insufficient_document_data: ["Social Security number", "Use an ID that clearly shows your name and birth date."],
  id_number_mismatch: ["Social Security number", "Check that your Social Security number matches your legal details."],
  id_number_unverified_other: ["Social Security number", "Check your number against your Social Security card."],
  id_number_type_not_supported: ["Social Security number", "Enter your U.S. Social Security number."],
} as const;

export function identityVerificationFailure(code: string | null) {
  const check = code && Object.hasOwn(failedChecks, code)
    ? failedChecks[code as keyof typeof failedChecks]
    : null;
  if (check) return { check: check[0], fix: check[1] };
  switch (code) {
    case "consent_declined":
      return { check: null, fix: "Review Stripe’s consent screen to continue." };
    case "country_not_supported":
      return { check: null, fix: "Use a U.S. photo ID and a U.S. Social Security number." };
    case "abandoned":
    case null:
      return { check: null, fix: "Open Stripe to start a new verification." };
    default:
      return { check: null, fix: "Review the details Stripe asks you to correct." };
  }
}
