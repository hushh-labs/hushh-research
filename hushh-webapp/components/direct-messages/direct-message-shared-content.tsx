"use client";

import Link from "next/link";
import { Component, type ReactNode } from "react";
import { FinanceShareMessage } from "@/components/finance/sharing/finance-share-message";
import { financeReference } from "@/lib/finance-sharing/contract";
import { AdvisorReviewMessage } from "@/components/finance/advisor/advisor-review-message";
import { advisorReviewReference } from "@/lib/advisor-review/contract";
import { WalletSharedCardMessage } from "@/components/wallet/wallet-shared-card-message";
import { WalletCardAccessMessage } from "@/components/wallet/wallet-card-access-message";
import { cardAccessReference } from "@/lib/services/wallet-card-access-service";
import { isWalletCardShare } from "@/lib/wallet/wallet-card-share";
import {
  cardRequestReference,
  walletCardRequestHref,
} from "@/lib/wallet/card-request";
import {
  answerRequestReference,
  infoRequestReference,
  isPeopleShareReference,
  locationShareReference,
} from "@/lib/direct-messages/shared-content-contract";
import { AnswerRequestCard } from "@/components/consent/answer-request-card";
import { DirectMessageInfoRequestCard } from "./direct-message-info-request-card";
import { DirectMessageLocationShareCard } from "./direct-message-location-share-card";
import { messageSearchRanges } from "@/lib/direct-messages/message-search";

/** Per-card crash isolation so a stale or malformed authorization card never crashes a conversation. */
class SharedCardErrorBoundary extends Component<
  { children: ReactNode; fallbackLabel: string },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return (
        <div className="rounded-xl border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
          <p role="status">{this.props.fallbackLabel} is temporarily unavailable.</p>
          <button
            type="button"
            data-voice-control-id="messages-retry-shared-card"
            className="min-h-11 px-2 font-medium underline underline-offset-4"
            onClick={() => this.setState({ failed: false })}
          >
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/** Only ordinary message text may be copied; opaque shares keep their own owner. */
export function directMessagePlainText(content: string): string | null {
  if (
    advisorReviewReference(content) ||
    financeReference(content) ||
    cardRequestReference(content) ||
    cardAccessReference(content) ||
    isWalletCardShare(content) ||
    isPeopleShareReference(content)
  ) {
    return null;
  }
  return content;
}

/** Human-readable label for non-wallet shared cards so copy/search never leak internal codes. */
export function directMessageReadableLabel(content: string): string | null {
  if (isWalletCardShare(content)) return null;
  if (answerRequestReference(content)) return "Question request";
  if (infoRequestReference(content)) return "Information request";
  if (locationShareReference(content)) return "Live location share";
  if (advisorReviewReference(content)) return "Advisor review";
  if (financeReference(content)) return "Shared finance access";
  if (cardRequestReference(content)) return "Card request";
  if (cardAccessReference(content)) return "Shared card access";
  return null;
}

/** React text nodes keep message content inert even when a search contains HTML or regex characters. */
export function MessageSearchText({ text, query = "", className }: { text: string; query?: string; className?: string }) {
  const ranges = messageSearchRanges(text, query);
  if (!ranges.length) return text;
  const parts: ReactNode[] = [];
  let previous = 0;
  for (const { start, end } of ranges) {
    parts.push(text.slice(previous, start), <mark key={start} className={className}>{text.slice(start, end)}</mark>);
    previous = end;
  }
  parts.push(text.slice(previous));
  return <>{parts}</>;
}

/** Opaque share messages resolve through their own live authorization owner. */
export function DirectMessageSharedContent({
  content,
  senderIsViewer,
  peerPersonRef,
  textClassName,
  searchQuery,
  highlightClassName,
  onRequestAnother,
  onShareAgain,
}: {
  content: string;
  senderIsViewer: boolean;
  peerPersonRef?: string | null;
  textClassName?: string;
  searchQuery?: string;
  highlightClassName?: string;
  onRequestAnother?: () => void;
  onShareAgain?: () => void;
}) {
  const answerRequest = answerRequestReference(content);
  if (answerRequest) {
    return (
      <SharedCardErrorBoundary key={`answer:${answerRequest}`} fallbackLabel="This request card">
        <div
          data-testid={`dm-answer-request-card-${answerRequest}`}
          className="min-w-[240px] max-w-[360px]"
        >
          <AnswerRequestCard requestId={answerRequest} embedded messagesLane />
        </div>
      </SharedCardErrorBoundary>
    );
  }
  const infoRequest = infoRequestReference(content);
  if (infoRequest) {
    return (
      <SharedCardErrorBoundary key={`info:${infoRequest}`} fallbackLabel="This information request">
        <DirectMessageInfoRequestCard
          bundleId={infoRequest}
          senderIsViewer={senderIsViewer}
          peerPersonRef={peerPersonRef}
          onRequestAnother={onRequestAnother}
        />
      </SharedCardErrorBoundary>
    );
  }
  const locationShare = locationShareReference(content);
  if (locationShare) {
    return (
      <SharedCardErrorBoundary key={`location:${locationShare}`} fallbackLabel="This location share">
        <DirectMessageLocationShareCard
          grantId={locationShare}
          senderIsViewer={senderIsViewer}
          onShareAgain={onShareAgain}
        />
      </SharedCardErrorBoundary>
    );
  }
  const advisor = advisorReviewReference(content);
  if (advisor) return <AdvisorReviewMessage id={advisor} />;
  const finance = financeReference(content);
  if (finance) return <FinanceShareMessage grantId={finance} />;
  const request = cardRequestReference(content);
  if (request)
    return (
      <Link
        className="underline underline-offset-4"
        href={walletCardRequestHref(request)}
      >
        View card request
      </Link>
    );
  const card = cardAccessReference(content);
  if (card)
    return (
      <WalletCardAccessMessage grantId={card} senderIsViewer={senderIsViewer} />
    );
  if (isWalletCardShare(content))
    return (
      <WalletSharedCardMessage
        content={content}
        peerPersonRef={peerPersonRef ?? null}
        senderIsViewer={senderIsViewer}
      />
    );
  return content ? (
    <p className={`${textClassName ?? ""} whitespace-pre-wrap break-words`}>
      <MessageSearchText text={content} query={searchQuery} className={highlightClassName} />
    </p>
  ) : null;
}
