import { Siren } from "@/components/icons";
import { cn } from "@/lib/utils";

export function SmsTextIcon({ className }: { className?: string }) {
  return (
    <span
      className="inline-flex items-center justify-center"
      data-one-sms-text-icon=""
    >
      <Siren
        className={cn("h-[18px] w-[18px]", className)}
        aria-hidden="true"
      />
    </span>
  );
}
