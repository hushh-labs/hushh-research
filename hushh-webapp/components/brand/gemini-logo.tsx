import { useId } from "react";

import { cn } from "@/lib/utils";

/**
 * Gemini's four-point brand mark. Keep this isolated as a brand asset: it is
 * not an app accent or a replacement for Hussh iconography.
 */
export function GeminiLogo({
  className,
  title = "Gemini",
  tone = "brand",
  decorative = false,
}: {
  className?: string;
  title?: string;
  tone?: "brand" | "monochrome";
  decorative?: boolean;
}) {
  const gradientId = useId();
  const isMonochrome = tone === "monochrome";

  return (
    <svg
      viewBox="0 0 48 48"
      data-brand-mark="gemini"
      data-brand-tone={tone}
      className={cn("h-6 w-6 shrink-0", className)}
      {...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": title })}
    >
      {decorative ? null : <title>{title}</title>}
      {isMonochrome ? null : (
        <defs>
          <linearGradient id={gradientId} x1="6" y1="5" x2="42" y2="43" gradientUnits="userSpaceOnUse">
            <stop stopColor="#EA4335" />
            <stop offset="0.28" stopColor="#FBBC05" />
            <stop offset="0.5" stopColor="#34A853" />
            <stop offset="0.74" stopColor="#4285F4" />
            <stop offset="1" stopColor="#A142F4" />
          </linearGradient>
        </defs>
      )}
      <path
        fill={isMonochrome ? "currentColor" : `url(#${gradientId})`}
        d="M24 0c0 13.255-10.745 24-24 24 13.255 0 24 10.745 24 24 0-13.255 10.745-24 24-24C34.745 24 24 13.255 24 0Z"
      />
    </svg>
  );
}
