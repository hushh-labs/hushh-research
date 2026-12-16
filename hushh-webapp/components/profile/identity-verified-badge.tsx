import { Check } from "@/components/icons";
import { cn } from "@/lib/utils";

export function IdentityVerifiedBadge({ className, simulated = false }: { className?: string; simulated?: boolean }) {
  const label = simulated ? "Test identity verified" : "Identity verified";
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className={cn(
        "inline-grid size-4 place-items-center rounded-full ring-2 ring-background",
        simulated
          ? "bg-[color:var(--app-warning-tint)] text-[color:var(--app-warning-deep)]"
          : "bg-[color:var(--app-success)] text-[color:var(--app-success-fg)]",
        className,
      )}
    >
      <Check className="size-3" aria-hidden />
    </span>
  );
}
