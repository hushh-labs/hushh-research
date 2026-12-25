// SPDX-License-Identifier: Apache-2.0
"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  isChunkLoadError,
  safeErrorClass,
  tryOneShotChunkReload,
} from "@/lib/errors/chunk-load-recovery";

type ChatTranscriptRowErrorBoundaryProps = {
  children: ReactNode;
  resetKey?: string | number | null;
};

type BoundaryState = {
  hasError: boolean;
};

/**
 * Isolates render exceptions on any single restored or live transcript row so
 * malformed historical items never crash the entire workspace into GlobalError.
 */
export class ChatTranscriptRowErrorBoundary extends Component<
  ChatTranscriptRowErrorBoundaryProps,
  BoundaryState
> {
  state: BoundaryState = { hasError: false };

  static getDerivedStateFromError(): BoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, _errorInfo: ErrorInfo): void {
    const isChunkError = isChunkLoadError(error);
    console.error("[ChatTranscriptRowErrorBoundary]", {
      errorClass: safeErrorClass(error),
      isChunkError,
    });
    if (isChunkError) {
      tryOneShotChunkReload("chat-row");
    }
  }

  componentDidUpdate(prevProps: ChatTranscriptRowErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  private handleRetry = () => {
    this.setState({ hasError: false });
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <div
        role="status"
        data-testid="chat-row-error-fallback"
        className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-3.5 py-2.5 text-xs text-muted-foreground"
      >
        <span>An earlier item in this conversation couldn&apos;t be displayed.</span>
        <Button
          type="button"
          variant="secondary"
          size="xs"
          onClick={this.handleRetry}
        >
          Retry
        </Button>
      </div>
    );
  }
}

type StructuredExperienceErrorBoundaryProps = {
  children: ReactNode;
  experienceType?: string | null;
  resetKey?: string | number | null;
  /** What to show instead of the plain Retry row. */
  fallback?: ReactNode;
};

/**
 * Isolates individual structured cards inside an assistant turn so prose stays
 * readable even if a historical interactive card payload cannot render.
 */
export class StructuredExperienceErrorBoundary extends Component<
  StructuredExperienceErrorBoundaryProps,
  BoundaryState
> {
  state: BoundaryState = { hasError: false };

  static getDerivedStateFromError(): BoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, _errorInfo: ErrorInfo): void {
    const isChunkError = isChunkLoadError(error);
    console.error("[StructuredExperienceErrorBoundary]", {
      errorClass: safeErrorClass(error),
      experienceType: String(this.props.experienceType || "").slice(0, 64),
      isChunkError,
    });
    if (isChunkError) {
      tryOneShotChunkReload("structured-card");
    }
  }

  componentDidUpdate(prevProps: StructuredExperienceErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      (prevProps.resetKey !== this.props.resetKey ||
        prevProps.experienceType !== this.props.experienceType)
    ) {
      this.setState({ hasError: false });
    }
  }

  private handleRetry = () => {
    this.setState({ hasError: false });
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    if (this.props.fallback) return this.props.fallback;
    return (
      <div
        role="status"
        data-testid="structured-experience-error-fallback"
        className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] px-3.5 py-2.5 text-xs text-muted-foreground"
      >
        <span>This interactive card couldn&apos;t be displayed.</span>
        <Button
          type="button"
          variant="secondary"
          size="xs"
          onClick={this.handleRetry}
        >
          Retry
        </Button>
      </div>
    );
  }
}

type ChatAuxiliarySectionErrorBoundaryProps = {
  children: ReactNode;
  section: string;
  resetKey?: string | number | null;
  fallback?: ReactNode;
};

/**
 * Isolates auxiliary non-transcript panels inside the chat workspace (arrival
 * stacks, mail attention nudges, active browser tasks, wallet widgets, review
 * cards, and history sidebars) so an unexpected failure degrades only that
 * auxiliary panel instead of unmounting the conversation into RouteError.
 */
export class ChatAuxiliarySectionErrorBoundary extends Component<
  ChatAuxiliarySectionErrorBoundaryProps,
  BoundaryState
> {
  state: BoundaryState = { hasError: false };

  static getDerivedStateFromError(): BoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, _errorInfo: ErrorInfo): void {
    const isChunkError = isChunkLoadError(error);
    console.error("[ChatAuxiliarySectionErrorBoundary]", {
      section: String(this.props.section || "").slice(0, 64),
      errorClass: safeErrorClass(error),
      isChunkError,
    });
    if (isChunkError) {
      tryOneShotChunkReload(`chat-aux-${String(this.props.section || "panel").slice(0, 32)}`);
    }
  }

  componentDidUpdate(prevProps: ChatAuxiliarySectionErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      (prevProps.resetKey !== this.props.resetKey ||
        prevProps.section !== this.props.section)
    ) {
      this.setState({ hasError: false });
    }
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return this.props.fallback ?? null;
  }
}
