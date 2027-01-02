"use client";

import { Component, useCallback, type ReactNode } from "react";
import { FinanceShareMessage } from "@/components/finance/sharing/finance-share-message";
import { financeReference } from "@/lib/finance-sharing/contract";
import { AdvisorReviewMessage } from "@/components/finance/advisor/advisor-review-message";
import { advisorReviewReference } from "@/lib/advisor-review/contract";
import { WalletSharedCardMessage } from "@/components/wallet/wallet-shared-card-message";
import { WalletCardAccessMessage } from "@/components/wallet/wallet-card-access-message";
import { cardAccessReference } from "@/lib/services/wallet-card-access-service";
import { isWalletCardShare } from "@/lib/wallet/wallet-card-share";
import { isLoginShareNotice, parseLoginShareNotice } from "@/lib/secrets/login-share";
import { SharedLoginCard } from "@/components/secrets/login-cards/shared-login-card";
import { cardRequestReference } from "@/lib/wallet/card-request";
import {
  answerRequestReference,
  infoRequestReference,
  isPeopleShareReference,
  locationShareReference,
} from "@/lib/direct-messages/shared-content-contract";
import { AnswerRequestCard } from "@/components/consent/answer-request-card";
import type { DirectMessageAnswerRequestPresentation } from "@/lib/services/direct-messages-service";
import { DirectMessageInfoRequestCard } from "./direct-message-info-request-card";
import { DirectMessageLocationShareCard } from "./direct-message-location-share-card";
import { DirectMessageCardRequestCard } from "./direct-message-card-request-card";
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
    isLoginShareNotice(content) ||
    isPeopleShareReference(content)
  ) {
    return null;
  }
  return content;
}

/** Structured cards and document attachments are managed by their own owner, not the message editor. */
export function canEditDirectMessage(message: {
  senderIsViewer: boolean;
  content: string;
  deletedForEveryoneAt?: string | null;
  attachment?: { kind: string; mimeType: string } | null;
}): boolean {
  const document = message.attachment?.kind === "document" && !message.attachment.mimeType?.startsWith("audio/");
  return message.senderIsViewer && !message.deletedForEveryoneAt && !document && directMessagePlainText(message.content) !== null;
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
  messageId,
  content,
  senderIsViewer,
  peerPersonRef,
  textClassName,
  searchQuery,
  highlightClassName,
  onRequestAnother,
  onShareAgain,
  onSearchTextChange,
  requestPresentation,
}: {
  messageId?: string;
  content: string;
  senderIsViewer: boolean;
  peerPersonRef?: string | null;
  textClassName?: string;
  searchQuery?: string;
  highlightClassName?: string;
  onRequestAnother?: () => void;
  onShareAgain?: () => void;
  onSearchTextChange?: (messageId: string, text: string | null) => void;
  requestPresentation?: DirectMessageAnswerRequestPresentation | null;
}) {
  const reportSearchText = useCallback(
    (text: string | null) => {
      if (messageId && onSearchTextChange) {
        onSearchTextChange(messageId, text);
      }
    },
    [messageId, onSearchTextChange],
  );
  const answerRequest = answerRequestReference(content);
  if (answerRequest) {
    return (
      <SharedCardErrorBoundary key={`answer:${answerRequest}`} fallbackLabel="This request card">
        <div
          data-testid={`dm-answer-request-card-${answerRequest}`}
          className="w-full max-w-[320px] min-w-0 rounded-[20px] border border-[#e4e6ec] bg-[#f5f6f9] p-4 text-left text-[color:var(--chat-text,var(--foreground))] dark:border-[color:var(--chat-line,var(--border))] dark:bg-[color:var(--chat-surface,var(--card))]"
        >
          <AnswerRequestCard
            requestId={answerRequest}
            embedded
            messagesLane
            initialPresentation={requestPresentation}
            onSearchTextChange={messageId && onSearchTextChange ? reportSearchText : undefined}
          />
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
          onSearchTextChange={messageId && onSearchTextChange ? reportSearchText : undefined}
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
          onSearchTextChange={messageId && onSearchTextChange ? reportSearchText : undefined}
        />
      </SharedCardErrorBoundary>
    );
  }
  const advisor = advisorReviewReference(content);
  if (advisor) {
    return (
      <SharedCardErrorBoundary key={`advisor:${advisor}`} fallbackLabel="This advisor review">
        <AdvisorReviewMessage id={advisor} />
      </SharedCardErrorBoundary>
    );
  }
  const finance = financeReference(content);
  if (finance) {
    return (
      <SharedCardErrorBoundary key={`finance:${finance}`} fallbackLabel="This finance share">
        <FinanceShareMessage grantId={finance} />
      </SharedCardErrorBoundary>
    );
  }
  const request = cardRequestReference(content);
  if (request)
    return (
      <SharedCardErrorBoundary key={`card-request:${request}`} fallbackLabel="This card request">
        <DirectMessageCardRequestCard requestId={request} senderIsViewer={senderIsViewer} />
      </SharedCardErrorBoundary>
    );
  const card = cardAccessReference(content);
  if (card) {
    return (
      <SharedCardErrorBoundary key={`card-access:${card}`} fallbackLabel="This wallet card">
        <div
          data-testid={`dm-wallet-access-card-${card}`}
          className="w-full max-w-[320px] min-w-0 rounded-[20px] border border-[#e4e6ec] bg-[#f5f6f9] p-4 text-left text-[color:var(--chat-text,var(--foreground))] dark:border-[color:var(--chat-line,var(--border))] dark:bg-[color:var(--chat-surface,var(--card))]"
        >
          <WalletCardAccessMessage grantId={card} senderIsViewer={senderIsViewer} />
        </div>
      </SharedCardErrorBoundary>
    );
  }
  if (isLoginShareNotice(content)) {
    const notice = parseLoginShareNotice(content);
    return notice ? (
      <SharedCardErrorBoundary key={`login-share:${notice.shareId}`} fallbackLabel="This shared login">
        <SharedLoginCard
          shareId={notice.shareId}
          label={notice.label}
          expiresAt={notice.expiresAt}
          senderIsViewer={senderIsViewer}
        />
      </SharedCardErrorBoundary>
    ) : (
      <p className={textClassName}>Shared login (unavailable)</p>
    );
  }
  if (isWalletCardShare(content)) {
    return (
      <SharedCardErrorBoundary key={`wallet-share:${content}`} fallbackLabel="This wallet card">
        <div
          data-testid="dm-wallet-shared-card"
          className="w-full max-w-[320px] min-w-0 rounded-[20px] border border-[#e4e6ec] bg-[#f5f6f9] p-4 text-left text-[color:var(--chat-text,var(--foreground))] dark:border-[color:var(--chat-line,var(--border))] dark:bg-[color:var(--chat-surface,var(--card))]"
        >
          <WalletSharedCardMessage
            content={content}
            peerPersonRef={peerPersonRef ?? null}
            senderIsViewer={senderIsViewer}
          />
        </div>
      </SharedCardErrorBoundary>
    );
  }
  return content ? (
    <p className={`${textClassName ?? ""} whitespace-pre-wrap break-words`}>
      <MessageSearchText text={content} query={searchQuery} className={highlightClassName} />
    </p>
  ) : null;
}
