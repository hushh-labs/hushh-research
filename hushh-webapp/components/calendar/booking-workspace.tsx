"use client";

import type { GoogleCalendarStatus } from "@/lib/services/google-calendar-service";
import { BookingLinksCard } from "./booking-links-card";
import { BookingReview } from "./booking-review";

/**
 * Booking links in Calendar. With a `reviewId` it is the review One prepared in chat;
 * otherwise it is the owner's links, where a new one is made from a short dialog.
 */
export function BookingWorkspace({ getIdToken, reviewId, status, preferredAccountId, close, variant }: {
  /** `pill` is the compact Booking control beside the Invitations heading; `banner` is the plain link in the hero banner. */
  variant?: "card" | "pill" | "banner";
  getIdToken: () => Promise<string>;
  status?: GoogleCalendarStatus;
  reviewId?: string;
  /** The Calendar account chosen at the top of the page. A new link books into it when it can be written to. */
  preferredAccountId?: string;
  close?: () => void;
}) {
  return reviewId
    ? <BookingReview getIdToken={getIdToken} reviewId={reviewId} close={close} />
    : <BookingLinksCard getIdToken={getIdToken} status={status} preferredAccountId={preferredAccountId} close={close} variant={variant} />;
}
