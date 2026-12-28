"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import {
  Check,
  ChevronRight,
  Database,
  FileUp,
  Lock,
  ShieldCheck,
} from "@/components/icons";
import { usePathname } from "next/navigation";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { Button } from "@/components/ui/button";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { FinanceDemoPhone } from "./finance-demo-phone";
import styles from "./finance-onboarding.module.css";

const slides = [
  {
    label: "Market",
    title: "Follow the market.",
    description: "Indexes and headlines at a glance.",
  },
  {
    label: "Portfolio",
    title: "Know what you own.",
    description: "Your holdings and mix, made clear.",
  },
  {
    label: "Stocks",
    title: "Let three agents debate.",
    description: "Fundamental, Sentiment and Valuation.",
  },
];

/** An illustrative introduction. Its shapes never represent the owner's portfolio. */
export function FinanceOnboardingDemo({
  onContinue,
}: {
  onContinue: () => void;
}) {
  const [scene, setScene] = useState({ slide: 0, previous: -1 });
  const { slide, previous } = scene;
  const [paused, setPaused] = useState(false);
  const [stillScene, setStillScene] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(true);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(query.matches);
    const visibility = () => setHidden(document.hidden);
    update();
    visibility();
    query.addEventListener("change", update);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      query.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const demoRef = useRef<HTMLElement>(null);
  const select = (next: number, manual = true) => {
    // A paused carousel remains readable when keyboard/Back/dots change scenes.
    // Play explicitly restarts the new scene, rather than leaving it at opacity 0.
    if (manual && paused) setStillScene(true);
    if (manual && next === slide && !paused) {
      // Replay the active illustration without unmounting the phone or losing focus.
      for (const node of demoRef.current?.querySelectorAll(
        `[data-scene="${slide}"], [data-demo-progress="true"]`,
      ) ?? [])
        for (const animation of node.getAnimations?.({ subtree: true }) ?? [])
          animation.currentTime = 0;
    }
    setScene((current) =>
      next === current.slide
        ? current
        : { slide: next, previous: current.slide },
    );
  };
  const pathname = usePathname();
  useBackLayer(pathname, 2, () => {
    if (slide === 0) return false;
    select(slide - 1);
    return true;
  });
  const touch = useRef<{ x: number; y: number } | null>(null);
  return (
    <section
      ref={demoRef}
      className={`${styles.surface} ${styles.demo}`}
      aria-label="Meet Finance"
      data-playing={!paused && !hidden && !reducedMotion}
      data-reduced-motion={reducedMotion || stillScene}
      onFocusCapture={(event) => {
        // Keyboard users must be able to read a scene without auto-advancement.
        // Pointer interaction does not silently disable the demonstration.
        if (event.target.matches(":focus-visible")) setPaused(true);
      }}
      onPointerDown={(event) => {
        touch.current =
          event.target instanceof Element && event.target.closest("button")
            ? null
            : { x: event.clientX, y: event.clientY };
      }}
      onPointerCancel={() => {
        touch.current = null;
      }}
      onPointerUp={(event) => {
        const start = touch.current;
        touch.current = null;
        if (!start) return;
        const dx = event.clientX - start.x;
        if (
          Math.abs(dx) > 50 &&
          Math.abs(dx) > Math.abs(event.clientY - start.y)
        )
          select(Math.max(0, Math.min(2, slide + (dx < 0 ? 1 : -1))));
      }}
    >
      <button type="button" className={styles.skipDemo} onClick={onContinue}>
        Skip
      </button>
      <div className={styles.introduction}>
        {slides.map((item, index) => (
          <div
            key={item.label}
            className={styles.introductionScene}
            data-active={slide === index}
            data-previous={previous === index}
            aria-hidden={slide !== index}
          >
            <p className={styles.eyebrow}>{item.label}</p>
            <h1 className={styles.title}>{item.title}</h1>
            <p className={styles.description}>{item.description}</p>
          </div>
        ))}
      </div>
      <div className={styles.phoneRegion}>
        <FinanceDemoPhone
          slide={slide}
          previous={previous}
          labels={slides.map((item) => item.label)}
        />
      </div>
      <div className={styles.demoFooter}>
        <div className={styles.playback}>
          <div
            className={styles.dots}
            role="group"
            aria-label="Finance introduction slides"
          >
            {slides.map((item, index) => (
              <button
                type="button"
                key={item.label}
                aria-label={`Show ${item.label} introduction`}
                aria-current={slide === index ? "step" : undefined}
                onClick={() => select(index)}
              >
                <span>
                  <i
                    key={slide}
                    data-demo-progress={index === slide}
                    style={{
                      animationDuration: `${slide === 2 ? 11800 : 5600}ms`,
                    }}
                    onAnimationEnd={(event) => {
                      if (
                        event.target === event.currentTarget &&
                        index === slide &&
                        !paused &&
                        !hidden &&
                        !reducedMotion
                      )
                        select((slide + 1) % slides.length, false);
                    }}
                  />
                </span>
              </button>
            ))}
          </div>
          {!reducedMotion && (
            <button
              type="button"
              className={styles.utility}
              aria-label={
                paused
                  ? "Play Finance introduction"
                  : "Pause Finance introduction"
              }
              onClick={() => {
                setStillScene(false);
                setPaused((value) => !value);
              }}
            >
              {paused ? "Play" : "Pause"}
            </button>
          )}
        </div>
        <button
          type="button"
          className={styles.primary}
          onClick={onContinue}
        >
          Continue
        </button>
      </div>
    </section>
  );
}

export type FinanceSource = "plaid" | "statement" | "sample";
export function FinanceSourcePicker({
  onConnect,
  onStatement,
  onSample,
  onSkip,
  onBack,
  embedded = false,
  busy,
  plaidAvailable,
  sampleAvailable,
  status,
  notice,
  onCancelPlaid,
  error,
}: {
  onConnect: () => void;
  onStatement: () => void;
  onSample: () => void;
  onSkip?: () => void;
  onBack?: () => void;
  embedded?: boolean;
  busy: boolean;
  plaidAvailable: boolean;
  sampleAvailable: boolean;
  status?: string;
  notice?: string | null;
  onCancelPlaid?: () => void;
  error?: string | null;
}) {
  const pathname = usePathname();
  useBackLayer(pathname, embedded ? 0 : 2, () => {
    if (busy) return true;
    if (!onBack) return false;
    onBack();
    return true;
  });
  const secondaryOptions = [
    {
      id: "statement" as const,
      title: "Upload a statement",
      description: "PDF, CSV, or XLSX (up to 25 MB) from Fidelity, Schwab, Zerodha, or any broker · Encrypted in your vault",
      Icon: FileUp,
      start: onStatement,
    },
    ...(sampleAvailable
      ? [
          {
            id: "sample" as const,
            title: "Try a sample",
            description: "Demo holdings · Replace anytime",
            Icon: Database,
            start: onSample,
          },
        ]
      : []),
  ];
  const Heading = embedded ? "h2" : "h1";
  return (
    <section
      className={`app-type-compact ${styles.surface} ${styles.sourcePicker} ${embedded ? styles.embeddedSourcePicker : ""}`}
      aria-label="Add your portfolio"
    >
      <div className={styles.sourceContent}>
        <div className={styles.sourceStack}>
          <div className={styles.importHeading}>
            {!embedded && (
              <span className={styles.stepPill}>
                <span className={styles.stepDot} aria-hidden="true" />
                Optional
              </span>
            )}
            <Heading className={styles.sourceTitle}>Add your portfolio</Heading>
            <p className={styles.sourceSubtitle}>
              Track your holdings, allocation, and stock verdicts tailored to
              your investing style.
            </p>
          </div>
          <div
            className={styles.sourceOptions}
            role="group"
            aria-label="Portfolio source"
            data-testid="finance-setup-source-options"
          >
            {plaidAvailable ? (
              <div
                className={styles.primaryCard}
                data-testid="finance-source-plaid-card"
              >
                <div className={styles.primaryMeta}>
                  <span className={styles.recommended}>Recommended</span>
                  <span className={styles.trustBadge}>
                    <Lock size={12} aria-hidden="true" />
                    Read-only
                  </span>
                </div>
                <div className={styles.primaryLead}>
                  <span className={styles.plaidTile} aria-hidden="true">
                    <Image
                      src="/icons/connectors/plaid.svg"
                      alt=""
                      width={22}
                      height={22}
                      className={styles.plaidIcon}
                    />
                  </span>
                  <div className={styles.primaryCopy}>
                    <p className={styles.primaryCardTitle}>
                      Connect your brokerage
                    </p>
                    <p className={styles.description}>
                      Connect with Plaid to import and refresh your holdings.
                      hussh can never place trades or move funds.
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="default"
                  size="flow"
                  className={styles.primaryCta}
                  data-source="plaid"
                  data-testid="finance-source-plaid"
                  disabled={busy}
                  onClick={() => {
                    if (!busy) onConnect();
                  }}
                >
                  <span>Connect brokerage with Plaid</span>
                  <ChevronRight size={17} aria-hidden="true" />
                </Button>
                <div className={styles.primaryTrustRow}>
                  <span className={styles.trustItem}>
                    <ShieldCheck size={14} aria-hidden="true" />
                    Encrypted in your vault
                  </span>
                  <span className={styles.trustItem}>
                    <Check size={14} aria-hidden="true" />
                    Credentials never shared with hussh
                  </span>
                </div>
              </div>
            ) : null}

            {plaidAvailable ? (
              <div className={styles.sourceDivider} aria-hidden="true">
                <span className={styles.dividerLine} />
                <span className={styles.dividerLabel}>
                  Or start another way
                </span>
                <span className={styles.dividerLine} />
              </div>
            ) : null}

            <div
              className={
                secondaryOptions.length === 1
                  ? `${styles.secondaryGrid} ${styles.secondaryGridSingle}`
                  : styles.secondaryGrid
              }
            >
              {secondaryOptions.map(({ id, title, description, Icon, start }) => (
                <button
                  key={id}
                  type="button"
                  className={styles.secondaryCard}
                  data-source={id}
                  data-testid={`finance-source-${id}`}
                  disabled={busy}
                  onClick={() => {
                    if (!busy) start();
                  }}
                >
                  <span className={styles.sourceIcon} aria-hidden="true">
                    <Icon size={20} />
                  </span>
                  <span className={styles.cardText}>
                    <span className={styles.secondaryTitleRow}>
                      <span className={styles.cardTitle}>{title}</span>
                      <ChevronRight
                        size={16}
                        className={styles.secondaryChevron}
                        aria-hidden="true"
                      />
                    </span>
                    <span className={styles.description}>{description}</span>
                  </span>
                  <MaterialRipple
                    variant="none"
                    effect="glass"
                    disableHover
                    disabled={busy}
                  />
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
      {(error || notice || busy || onSkip) && (
        <div className={styles.sourceFooter}>
          {error && <p className={styles.error} role="alert">{error}</p>}
          {!error && !busy && notice ? (
            <p className="ui-text-row-description text-muted-foreground" role="status">
              {notice}
            </p>
          ) : null}
          {busy && status && (
            <div className="flex flex-wrap items-center justify-center gap-3" role="status">
              <p className="ui-text-row-description text-muted-foreground">
                {status}
              </p>
              {onCancelPlaid ? (
                <Button
                  type="button"
                  variant="plain"
                  size="sm"
                  onClick={onCancelPlaid}
                  data-testid="finance-source-plaid-cancel"
                >
                  Cancel
                </Button>
              ) : null}
            </div>
          )}
          {onSkip && (
            <>
              <Button
                type="button"
                variant="plain"
                size="action"
                className={styles.skipButton}
                onClick={onSkip}
                disabled={busy}
              >
                Skip for now
              </Button>
              <p className={styles.skipHint}>
                You can still browse markets and stocks, and add a portfolio any
                time.
              </p>
            </>
          )}
        </div>
      )}
    </section>
  );
}

export function FinanceOnboardingComplete({
  onFinish,
  busy,
  rootSetup,
  deferred,
  plaidConnected = false,
  autoContinuing = false,
}: {
  onFinish: () => void;
  busy: boolean;
  rootSetup: boolean;
  deferred: boolean;
  plaidConnected?: boolean;
  autoContinuing?: boolean;
}) {
  return (
    <section
      className={`app-type-compact ${styles.complete}`}
      aria-labelledby="finance-complete-title"
    >
      <div>
        <span className={`${styles.completeIcon} ${plaidConnected ? styles.connectedIcon : ""}`} aria-hidden="true">
          <Check size={34} />
        </span>
        <h1 id="finance-complete-title" className="ui-text-page-title">
          {plaidConnected ? "Account connected" : "You're all set"}
        </h1>
        {autoContinuing && (
          <p className="ui-text-row-description text-muted-foreground" role="status">
            {rootSetup ? "Continuing setup…" : "Opening Finance…"}
          </p>
        )}
        {deferred && (
          <p className="ui-text-row-description text-muted-foreground">
            You can add your portfolio any time.
          </p>
        )}
      </div>
      {!autoContinuing && <Button
        type="button"
        size="standard"
        disabled={busy}
        onClick={onFinish}
        aria-busy={busy}
        data-voice-control-id="one-setup-finance-terminal"
      >
        {busy ? "Finishing…" : rootSetup ? "Continue setup" : "Open Finance"}
      </Button>}
    </section>
  );
}
