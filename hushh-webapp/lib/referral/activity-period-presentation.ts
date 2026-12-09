import type { ReferralPolicy } from "@/lib/services/referral-service";

/** One set of active-period rules for the web and native referral workspaces. */
export function activityPeriodPresentation(policy: ReferralPolicy) {
  const period = policy.scoring_period;
  if (!period) return null;
  const minutes = Math.ceil(period.required_active_seconds / 60);
  return {
    signup: "They sign up: In progress",
    qualification: `After setup, a referral qualifies after ${minutes} active minutes or one verified completed action.`,
    earningTitle: "Verified completed actions",
    earningDescription: "Counted once when an action completes successfully.",
    points: period.points_per_completion,
    bonuses: "No referral or streak bonuses apply in this period.",
    retainedRewards: "Past earned rewards are retained.",
    coverageNotice: period.coverage_scope === "verified_sources"
      ? "This UAT pilot counts only confirmed email sends, Calendar changes, and confirmed saves. Other actions are not counted."
      : null,
  };
}
