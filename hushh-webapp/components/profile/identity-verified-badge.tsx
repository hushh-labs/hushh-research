import { Check } from "@/components/icons";
import { cn } from "@/lib/utils";

export function IdentityVerifiedBadge({ className }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="Identity verified"
      title="Identity verified"
      className={cn(
        "inline-grid size-4 place-items-center rounded-full ring-2 ring-background",
        "bg-[color:var(--app-success)] text-[color:var(--app-success-fg)]",
        className,
      )}
    >
      <Check className="size-3" aria-hidden />
    </span>
  );
}
