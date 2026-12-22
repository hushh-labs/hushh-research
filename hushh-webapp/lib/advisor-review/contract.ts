import { z } from "zod";
import { recipientEnvelopeSchema } from "@/lib/finance-sharing/contract";

const finite = z.number().finite();
const short = z.string().max(200);
export const advisorSnapshotSchema = z
  .object({
    schema: z.literal("advisor-finance-snapshot-v1"),
    capturedAt: z.string().datetime(),
    source: z.enum(["statement", "plaid"]),
    period: z.string().max(100).nullable(),
    total: finite,
    cash: finite.nullable(),
    holdings: z
      .array(
        z
          .object({
            symbol: short,
            name: short,
            value: finite,
            quantity: finite.nullable(),
            costBasis: finite.nullable(),
            sector: short.nullable(),
            assetType: short.nullable(),
          })
          .strict(),
      )
      .max(2000),
    allocation: z
      .array(z.object({ name: short, value: finite }).strict())
      .max(100),
    history: z
      .array(z.object({ date: z.string().max(40), value: finite }).strict())
      .max(366),
    profile: z
      .object({
        horizon: z.enum(["short_term", "medium_term", "long_term"]).nullable(),
        risk: z.enum(["conservative", "balanced", "aggressive"]).nullable(),
        drawdown: z.enum(["reduce", "stay", "buy_more"]).nullable(),
        volatility: z.enum(["small", "moderate", "large"]).nullable(),
      })
      .strict(),
    nonce: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type AdvisorSnapshot = z.infer<typeof advisorSnapshotSchema>;
export type AdvisorCandidate = {
  userId: string;
  personRef: string;
  name: string;
  bio: string;
  crd: string | null;
  regulator?: string | null;
  firmName?: string | null;
  locality?: string | null;
  feeStructure?: string[];
  feeSummary?: string | null;
  certifications?: string[];
  rating?: number | null;
  reviewCount?: number | null;
  verified: true;
  servicesOffered?: string[];
  keyId: string | null;
  publicKeyJwk: JsonWebKey | null;
  ready: boolean;
};
export type AdvisorPlan = {
  amountCents: number;
  currency: "usd";
  interval: "one_time" | "month";
  services: string;
  cancellationTerms: string;
};
export const advisorSandboxPayoutSchema = z.object({
  mode: z.literal("test"),
  setup: z.enum(["setup_required", "ready", "restricted"]),
  latest: z.object({
    status: z.enum(["pending", "in_transit", "paid", "failed", "canceled"]),
    amountCents: z.number().int().nonnegative(),
    currency: z.literal("usd"),
  }).nullable(),
});
export type AdvisorSandboxPayout = z.infer<typeof advisorSandboxPayoutSchema>;
const instant = z.string().datetime({ offset: true });
export const advisorBillingSchema = z.object({
  mode: z.literal("test"),
  status: z.enum([
    "not_started", "preparing", "checkout_pending", "processing", "expired",
    "paid", "refunded", "partially_refunded",
    "active", "past_due", "cancelled", "unpaid", "incomplete", "unknown",
  ]),
  planRevision: z.number().int().nonnegative().optional(),
  amountCents: z.number().int().positive().optional(),
  paidAt: instant.optional(),
  lastPayment: z.object({
    status: z.enum(["paid", "refunded", "partially_refunded"]),
    amountCents: z.number().int().positive(),
    paidAt: instant,
  }).optional(),
});
export type AdvisorBilling = z.infer<typeof advisorBillingSchema>;
export const advisorMeetingSchema = z
  .object({
    id: z.string().uuid().optional(),
    status: z.enum([
      "proposed",
      "agreed",
      "review_ready",
      "booking",
      "retryable",
      "confirmed",
      "completed",
      "cancelled",
      "missing",
      "unknown",
    ]),
    startAt: instant.optional(),
    endAt: instant.optional(),
    timeZone: z.string().max(80).optional(),
    proposedBy: z.string().max(160).optional(),
    agreedBy: z.array(z.string().max(160)).max(2).optional(),
    operation: z.enum(["create", "cancel"]).optional(),
    calendarBinding: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    proposalId: z.string().max(200).optional(),
    invitationEmail: z.string().max(320).optional(),
    joinUrl: z.string().max(2000).nullable().optional(),
    eventId: z.string().max(2048).optional(),
    reviewExpiresAt: instant.optional(),
    automaticApprovalExpiresAt: instant.optional(),
  })
  .strict();
export type AdvisorMeeting = z.infer<typeof advisorMeetingSchema>;
const planSchema = z
  .object({
    amountCents: z.number().int().min(50).max(100000),
    currency: z.literal("usd"),
    interval: z.enum(["one_time", "month"]),
    services: z.string().max(1500),
    cancellationTerms: z.string().max(1500),
  })
  .strict();
export const advisorReviewSchema = z
  .object({
    id: z.string().uuid(),
    ownerUserId: z.string().min(1).max(160),
    ownerPersonRef: z.string().uuid(),
    advisorUserId: z.string().min(1).max(160),
    advisorPersonRef: z.string().uuid(),
    ownerName: z.string().max(300),
    advisorName: z.string().max(300),
    direction: z.enum(["outgoing", "received"]),
    status: z.enum([
      "pending",
      "accepted",
      "declined",
      "withdrawn",
      "stopped",
      "expired",
    ]),
    introduction: z.string().max(600),
    createdAt: instant,
    expiresAt: instant,
    serverNow: instant,
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    snapshotAvailable: z.boolean(),
    alreadyConnected: z.boolean().optional(),
    meeting: advisorMeetingSchema.nullable(),
    pastMeetings: z.array(advisorMeetingSchema).optional(),
    plan: planSchema.nullable(),
    planRevision: z.number().int().nonnegative(),
    // Present only once Stripe has confirmed the current plan's payment.
    payment: z
      .object({
        status: z.enum(["paid", "partially_refunded", "refunded"]),
        amountCents: z.number().int().min(0).max(100000),
        paidAt: instant,
      })
      .strict()
      .optional(),
    envelope: recipientEnvelopeSchema.optional(),
  })
  .strict();
export type AdvisorReview = z.infer<typeof advisorReviewSchema>;
export const advisorSnapshotContext = (
  id: string,
  owner: string,
  advisor: string,
) =>
  JSON.stringify([
    "advisor-finance-snapshot-v1",
    id,
    owner,
    advisor,
    "connect_and_share_finance_snapshot_v1",
    604800,
  ]);
export const advisorReviewReference = (text: string) =>
  /^\[advisor-review:([a-f0-9-]{36})\]$/i.exec(text)?.[1] ?? null;
export function advisorWorkspaceHref(id: string, advisor = false) {
  return `${advisor ? "/ria/clients" : "/one/finance/portfolio/analysis"}?advisorReview=${encodeURIComponent(id)}`;
}
