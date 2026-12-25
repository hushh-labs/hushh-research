type SosHoldProgressProps = {
  variant: "sms" | "composer";
  progress: number;
};

/** One visual sweep for either control; the panel owns timing and send authority. */
export function SosHoldProgress({ variant, progress }: SosHoldProgressProps) {
  const sms = variant === "sms";
  if (!sms && progress <= 0) return null;
  const clampedProgress = Math.max(0, Math.min(1, progress));

  if (sms) {
    // Use exact circle circumference in viewBox coordinates; combining
    // pathLength="100" with non-scaling-stroke finishes early in Chromium.
    const radius = 168;
    const circumference = 2 * Math.PI * radius;
    return (
      <svg
        viewBox="0 0 344 344"
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full"
      >
        <circle
          cx="172"
          cy="172"
          r={radius}
          fill="none"
          stroke="var(--sos-ring-track)"
          strokeWidth={4}
        />
        {clampedProgress > 0 ? (
          <circle
            data-testid="sos-sms-progress"
            cx="172"
            cy="172"
            r={radius}
            fill="none"
            stroke="var(--app-destructive)"
            strokeWidth={8}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - clampedProgress)}
            transform="rotate(-90 172 172)"
          />
        ) : null}
      </svg>
    );
  }

  // Start at the top, clockwise. The composer ring follows its existing pill
  // so both the timer and Cancel remain inside the outline without overlap.
  const outline = "M36 2 H50 a20 20 0 0 1 0 40 H22 a20 20 0 0 1 0 -40 Z";

  return (
    <svg
      viewBox="0 0 72 44"
      preserveAspectRatio="none"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    >
      <path
        d={outline}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.25}
        strokeWidth="2"
        vectorEffect="non-scaling-stroke"
      />
      <path
        data-testid="sos-send-progress"
        d={outline}
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        pathLength="100"
        strokeDasharray="100"
        strokeDashoffset={100 * (1 - clampedProgress)}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
