import { cn } from "@/lib/utils";

type SmsTextIconSize = "xs" | "sm" | "md" | "lg";

const SIZE_CLASSES: Record<SmsTextIconSize, string> = {
  xs: "h-5 w-5 text-[7.5px] tracking-[-0.02em]",
  sm: "h-7 w-7 text-[9.5px] tracking-[-0.02em]",
  md: "h-9 w-9 text-[11px] tracking-[-0.02em]",
  lg: "h-14 w-14 text-[16px] tracking-[-0.01em]",
};

export function SmsTextIcon({
  size = "md",
  bare = false,
  className,
}: {
  size?: SmsTextIconSize;
  /** When a parent already paints the red circle badge, render only the SMS label. */
  bare?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-one-sms-text-icon=""
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center font-bold uppercase leading-none",
        !bare &&
          "rounded-full bg-[color:var(--app-destructive)] text-[color:var(--app-destructive-fg)]",
        !bare && SIZE_CLASSES[size],
        className,
      )}
    >
      SMS
    </span>
  );
}
