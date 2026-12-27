import type { LucideIcon } from "@/components/icons";

/** Supporting section beneath the public workspace's shared title and tabs. */
export function KnowledgeSectionHeader({ title, description, icon: Icon, tone = "blue" }: {
  title: string;
  description: string;
  icon: LucideIcon;
  tone?: "blue" | "purple" | "green";
}) {
  const tones = {
    blue: "bg-blue-500/10 text-blue-600 dark:bg-blue-400/15 dark:text-blue-300",
    purple: "bg-violet-500/10 text-violet-600 dark:bg-violet-400/15 dark:text-violet-300",
    green: "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300",
  };
  return (
    <header className="flex items-center gap-3.5 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-separator)]/80 bg-[color:var(--app-card-surface-default-solid)] [--knowledge-inset:14px] sm:[--knowledge-inset:16px] p-[var(--knowledge-inset)]">
      <span
        className={`flex size-10 shrink-0 items-center justify-center rounded-[max(6px,calc(var(--app-card-radius-standard)-var(--knowledge-inset)))] ${tones[tone]}`}
      >
        <Icon className="size-5" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <h2
          data-profile-role="header"
          className="text-[17px] font-semibold leading-6 tracking-[-0.02em] text-foreground"
        >
          {title}
        </h2>
        <p
          data-profile-role="description"
          className="mt-0.5 text-[14px] leading-5 text-foreground/75"
        >
          {description}
        </p>
      </div>
    </header>
  );
}
