"use client";

import { Component, createRef, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@hushh/morphy/ui/button";
import { Card } from "@hushh/morphy/ui/card";
import { AlertTriangle } from "@/components/icons";
import {
  isChunkLoadError,
  safeErrorClass,
  safeReactErrorCode,
  tryOneShotChunkReload,
} from "@/lib/errors/chunk-load-recovery";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

interface Props {
  children: ReactNode;
  fallbackRoute?: string;
}

interface State {
  hasError: boolean;
  error: Error | null;
}

/**
 * Route-level error boundary for KAI/RIA layouts.
 * Catches render errors, triggers one-shot reload on stale deploy chunks,
 * and shows a morphy-styled recovery UI without logging sensitive payloads.
 */
export class RouteErrorBoundary extends Component<Props, State> {
  private errorContainerRef = createRef<HTMLDivElement>();

  constructor(props: Props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidUpdate(_prevProps: Props, prevState: State) {
    if (this.state.hasError && !prevState.hasError) {
      this.errorContainerRef.current?.focus();
    }
  }

  componentDidCatch(error: Error, _errorInfo: ErrorInfo) {
    const isChunkError = isChunkLoadError(error);
    console.error("[RouteErrorBoundary]", {
      errorClass: safeErrorClass(error),
      reactCode: safeReactErrorCode(error) || undefined,
      isChunkError,
    });
    if (isChunkError) {
      tryOneShotChunkReload("route-boundary");
    }
  }

  private handleRetry = () => {
    this.setState({ hasError: false, error: null });
  };

  private handleGoHome = () => {
    requestInternalAppNavigation({
      href: this.props.fallbackRoute ?? "/",
      replace: true,
      scroll: false,
    });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          ref={this.errorContainerRef}
          role="alert"
          aria-atomic="true"
          tabIndex={-1}
          className="flex min-h-[60vh] flex-col items-center justify-center px-6 outline-none"
        >
          <Card
            preset="default"
            effect="glass"
            glassAccent="soft"
            className="mx-auto w-full max-w-sm text-center"
          >
            <div className="flex flex-col items-center gap-4">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-red-500/12 to-orange-500/12 dark:from-red-400/16 dark:to-orange-400/16">
                <AlertTriangle className="h-7 w-7 text-red-500 dark:text-red-400" aria-hidden="true" />
              </div>
              <div className="space-y-1.5">
                <h2 className="text-lg font-semibold tracking-tight">Something went wrong</h2>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  An unexpected error occurred. You can try again or return to the home screen.
                </p>
              </div>
              <div className="flex gap-3 pt-1">
                <Button
                  type="button"
                  variant="muted"
                  effect="glass"
                  size="sm"
                  className="min-h-[44px]"
                  onClick={this.handleRetry}
                >
                  Try again
                </Button>
                <Button
                  type="button"
                  variant="blue-gradient"
                  effect="fill"
                  size="sm"
                  className="min-h-[44px]"
                  onClick={this.handleGoHome}
                >
                  Go home
                </Button>
              </div>
            </div>
          </Card>
        </div>
      );
    }

    return this.props.children;
  }
}

type WorkspaceSurfaceErrorBoundaryProps = {
  children: ReactNode;
  surfaceId: string;
  surfaceLabel: string;
  resetKey?: string | number | null;
};

type WorkspaceSurfaceBoundaryState = {
  hasError: boolean;
};

/**
 * Isolates render exceptions inside one retained primary workspace tab or side
 * drawer so a malformed record or transient chunk failure never tears down
 * sibling tabs or wipes unlocked in-memory vault keys.
 */
export class WorkspaceSurfaceErrorBoundary extends Component<
  WorkspaceSurfaceErrorBoundaryProps,
  WorkspaceSurfaceBoundaryState
> {
  state: WorkspaceSurfaceBoundaryState = { hasError: false };

  static getDerivedStateFromError(): WorkspaceSurfaceBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, _errorInfo: ErrorInfo): void {
    const isChunkError = isChunkLoadError(error);
    const cleanSurface = String(this.props.surfaceId || "workspace").slice(0, 48);
    console.error("[WorkspaceSurfaceErrorBoundary]", {
      surfaceId: cleanSurface,
      errorClass: safeErrorClass(error),
      reactCode: safeReactErrorCode(error) || undefined,
      isChunkError,
    });
    if (isChunkError) {
      tryOneShotChunkReload(`surface-${cleanSurface}`);
    }
  }

  componentDidUpdate(prevProps: WorkspaceSurfaceErrorBoundaryProps): void {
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
        role="alert"
        aria-atomic="true"
        data-testid={`workspace-surface-error-${this.props.surfaceId}`}
        className="flex min-h-[40vh] flex-col items-center justify-center px-6 py-10"
      >
        <Card
          preset="default"
          effect="glass"
          glassAccent="soft"
          className="mx-auto w-full max-w-sm text-center"
        >
          <div className="flex flex-col items-center gap-3.5">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-red-500/12 to-orange-500/12 dark:from-red-400/16 dark:to-orange-400/16">
              <AlertTriangle
                className="h-6 w-6 text-red-500 dark:text-red-400"
                aria-hidden="true"
              />
            </div>
            <div className="space-y-1">
              <h2 className="text-base font-semibold tracking-tight">
                {this.props.surfaceLabel} ran into an issue
              </h2>
              <p className="text-sm leading-relaxed text-muted-foreground">
                Your session and other workspaces remain intact. Try reloading this view.
              </p>
            </div>
            <Button
              type="button"
              variant="muted"
              effect="glass"
              size="sm"
              className="min-h-[44px]"
              onClick={this.handleRetry}
            >
              Try again
            </Button>
          </div>
        </Card>
      </div>
    );
  }
}
