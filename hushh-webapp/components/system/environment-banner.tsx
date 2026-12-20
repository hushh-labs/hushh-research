import type { EnvironmentNotice } from "@/lib/app-env";

/**
 * Persistent build label for every non-production build. It has no dismiss
 * control: the environment cannot change at runtime, so the label cannot
 * either. The root layout reserves its height in the shared top inset
 * (`--environment-banner-height`), so shell chrome sits below it.
 */
export function EnvironmentBanner({ notice }: { notice: EnvironmentNotice | null }) {
  if (!notice) return null;
  return (
    <div
      data-environment-banner={notice.environment}
      role="status"
      className="environment-banner fixed inset-x-0 z-(--z-system) pointer-events-none flex items-center justify-center border-b border-amber-500/30 text-[12px] font-medium leading-none text-amber-900 dark:text-amber-200"
    >
      <span className="min-w-0 truncate">{notice.message}</span>
    </div>
  );
}
